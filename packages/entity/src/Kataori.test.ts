import { QExpr as qe } from "@kataori/db";
import { GraphQLScalarType, graphql, Kind } from "graphql";
import { vi } from "vitest";
import { EntityBuilder } from "./builder/EntityBuilder.js";
import { fieldInput } from "./builder/fieldInput.js";
import { gql } from "./builder/gql.js";
import { createKataori } from "./Kataori.js";

const Label = gql.defineType(
  { name: "Label", type: "object", fields: { text: gql.type("String") } },
  (v): v is { text: string } =>
    typeof v === "object" &&
    v !== null &&
    "text" in v &&
    typeof v.text === "string",
);
const Post = new EntityBuilder("Post", "posts", "id")
  .addField("id", gql.type("ID"))
  .addField("title", gql.type("String"))
  .build();
const User = new EntityBuilder("User", "users", "id")
  .addField("id", gql.type("ID"))
  .addField("name", gql.type("String"))
  .addComputedField(
    "label",
    gql.type(Label),
    [fieldInput.column("name", String)],
    ([name]) => ({ text: name }),
  )
  .addEntityField("posts", Post, {
    array: true,
    condition: (p, c) => qe.eq(qe.field(p, "id"), qe.field(c, "user_id")),
  })
  .build();

test("entity queries connect aliases, fragments, directives, computed objects and context to the runner", async () => {
  const rawQuery = vi.fn().mockResolvedValue([
    [1, "Alice", 10, "first"],
    [1, "Alice", 11, "second"],
  ]);
  const client = { rawQuery, rawCommand: vi.fn() };
  const context = vi.fn((raw: unknown): { tenantId: string } => {
    if (
      !raw ||
      typeof raw !== "object" ||
      !("tenant" in raw) ||
      typeof raw.tenant !== "string"
    )
      throw new Error("tenant required");
    return { tenantId: raw.tenant };
  });
  const query = vi.fn(({ ctx }: { ctx: { tenantId: string } }) => {
    expect(ctx.tenantId).toBe("a");
    return {};
  });
  const app = createKataori({
    entities: { User, Post },
    types: [Label],
    client,
    context,
  }).entityQuery("users", { entity: "User", query });
  const { schema, typeDefs } = app.build();
  expect(typeDefs).toContain("users: [User!]!");
  const response = await graphql({
    schema,
    contextValue: { tenant: "a" },
    variableValues: { show: true },
    source: `query($show:Boolean!){
    people:users { id ...Names first:posts {id} second:posts {title @include(if:$show)} label {text} }
  } fragment Names on User { name }`,
  });
  expect(response.errors).toBeUndefined();
  expect(response.data).toEqual({
    people: [
      {
        id: "1",
        name: "Alice",
        first: [{ id: "10" }, { id: "11" }],
        second: [{ title: "first" }, { title: "second" }],
        label: { text: "Alice" },
      },
    ],
  });
  expect(rawQuery).toHaveBeenCalledTimes(1);
  expect(rawQuery.mock.calls[0][0].match(/LEFT JOIN/g)).toHaveLength(1);
  expect(context).toHaveBeenCalledTimes(1);
  rawQuery.mockClear().mockResolvedValue([[1], [2]]);
  const names = await graphql({
    schema,
    contextValue: { tenant: "a" },
    source: "{ users { __typename posts @skip(if:true) {title} } }",
  });
  expect(names.errors).toBeUndefined();
  expect(names.data).toEqual({
    users: [{ __typename: "User" }, { __typename: "User" }],
  });
  expect(rawQuery.mock.calls[0][0]).not.toContain("JOIN");
  rawQuery.mockClear();
  const invalid = await graphql({
    schema,
    contextValue: {},
    source: "{ users {id} }",
  });
  expect(invalid.errors?.[0].message).toBe("tenant required");
  expect(rawQuery).not.toHaveBeenCalled();
});

const Timestamp = gql.defineType(
  { name: "Timestamp", type: "scalar" },
  (v): v is Date => v instanceof Date && Number.isFinite(v.getTime()),
);
const parseDate = (v: unknown) => {
  if (typeof v !== "string") throw new Error("date string required");
  const date = new Date(v);
  if (!Timestamp.validate(date)) throw new Error("invalid date");
  return date;
};
const TimestampScalar = new GraphQLScalarType({
  name: "Timestamp",
  serialize: (v) => {
    if (!Timestamp.validate(v)) throw new Error("Date required");
    return v.toISOString();
  },
  parseValue: parseDate,
  parseLiteral: (node) => {
    if (node.kind !== Kind.STRING) throw new Error("date literal required");
    return parseDate(node.value);
  },
});

test("custom scalar input coercion and output serialization are wired for queries and mutations", async () => {
  const seen = vi.fn((date: Date) => date);
  const app = createKataori({
    entities: {},
    types: [Timestamp],
    scalars: [TimestampScalar],
  })
    .query("echo", {
      type: gql.type(Timestamp),
      args: { value: gql.type(Timestamp) },
      resolve: ({ args }) => seen(args.value),
    })
    .mutation("save", {
      type: gql.type(Timestamp),
      args: { value: gql.type(Timestamp) },
      resolve: async ({ args }) => seen(args.value),
    });
  const { schema } = app.build();
  const date = "2026-12-02T00:00:00.000Z";
  for (const options of [
    {
      source: "query($date:Timestamp!){echo(value:$date)}",
      variableValues: { date },
    },
    { source: `mutation { save(value:"${date}") }` },
  ]) {
    const response = await graphql({ schema, ...options });
    expect(response.errors).toBeUndefined();
    expect(Object.values(response.data!)).toEqual([date]);
  }
  expect(seen.mock.calls[0][0]).toBeInstanceOf(Date);
  const bad = await graphql({
    schema,
    source: "query($date:Timestamp!){echo(value:$date)}",
    variableValues: { date: 12 },
  });
  expect(bad.errors).toHaveLength(1);
  expect(seen).toHaveBeenCalledTimes(2);
});

test("typed input guards, optional arguments and output guards are enforced", async () => {
  const Filter = gql.defineType(
    { name: "Filter", type: "input", fields: { term: gql.type("String") } },
    (v): v is { term: string } =>
      typeof v === "object" &&
      v !== null &&
      "term" in v &&
      typeof v.term === "string" &&
      v.term.length > 0,
  );
  const seen = vi.fn();
  const app = createKataori({ entities: {}, types: [Filter] })
    .query("search", {
      type: gql.type("String"),
      args: {
        filter: gql.type(Filter),
        prefix: gql.type("String", false, true),
      },
      resolve: ({ args }) => {
        seen(args);
        return (args.prefix ?? "") + args.filter.term;
      },
    })
    .query("bad", {
      type: gql.type("Int"),
      resolve: () => "wrong" as unknown as number,
    });
  const { schema } = app.build();
  expect(
    (await graphql({ schema, source: '{search(filter:{term:"ok"})}' })).data,
  ).toEqual({ search: "ok" });
  expect(seen.mock.calls[0][0]).not.toHaveProperty("prefix");
  expect(
    (await graphql({ schema, source: '{search(filter:{term:""})}' }))
      .errors?.[0].message,
  ).toContain("Query.search(filter)");
  expect(
    (await graphql({ schema, source: "{bad}" })).errors?.[0].message,
  ).toContain("Query.bad");
});

const resolveLabel = (_value: unknown, ctx: { tenant: string }) => {
  expect(ctx).toEqual({ tenant: "scope" });
  return "Label";
};
test("union type resolution and numeric scalar defaults integrate into executable schemas", async () => {
  const Result = gql.defineType(
    { name: "Result", type: "union", types: [gql.type(Label)] },
    Label.validate,
  );
  const app = createKataori({
    entities: {},
    types: [
      Label,
      Result,
      { name: "Decimal", type: "scalar" },
      { name: "BigInt", type: "scalar" },
    ],
    resolveTypes: { Result: resolveLabel },
    context: (raw: unknown) => ({ tenant: String(raw) }),
  })
    .query("result", {
      type: gql.type(Result),
      resolve: () => ({ text: "ok" }),
    })
    .query("decimal", {
      type: gql.type("Decimal"),
      resolve: () => "9007199254740993.000000000000000001",
    })
    .query("big", {
      type: gql.type("BigInt"),
      resolve: () => 9007199254740993n,
    });
  const response = await graphql({
    schema: app.build().schema,
    contextValue: "scope",
    source: "{result {...on Label{text}} decimal big}",
  });
  expect(response.errors).toBeUndefined();
  expect(response.data).toEqual({
    result: { text: "ok" },
    decimal: "9007199254740993.000000000000000001",
    big: "9007199254740993",
  });
});

test("build fails on missing scalar/resolver, invalid roots and duplicate operations", () => {
  expect(() =>
    createKataori({ entities: {}, types: [Timestamp] })
      .query("time", { type: gql.type(Timestamp), resolve: () => new Date() })
      .build(),
  ).toThrow("Scalar implementation required");
  expect(() => createKataori({ entities: {} }).build()).toThrow();
  const app = createKataori({ entities: {} }).query("ping", {
    type: gql.type("String"),
    resolve: () => "pong",
  });
  expect(() =>
    app.query("ping", { type: gql.type("String"), resolve: () => "x" }),
  ).toThrow("Duplicate");
  app.definition.addQuery("missing", gql.type("String"));
  expect(() => app.build()).toThrow("Resolver required");
  expect(() => createKataori({ entities: { Wrong: Post } })).toThrow(
    "must match",
  );
});

test("built schemas do not acquire operations registered later", async () => {
  const app = createKataori({ entities: {} }).query("first", {
    type: gql.type("Int"),
    resolve: () => 1,
  });
  const first = app.build();
  app.query("second", { type: gql.type("Int"), resolve: () => 2 });
  expect(
    (await graphql({ schema: first.schema, source: "{second}" })).errors,
  ).toHaveLength(1);
  expect(
    (await graphql({ schema: app.build().schema, source: "{second}" })).data,
  ).toEqual({ second: 2 });
});

test("single entity GraphQL queries are nullable and inherit arguments, context and selections", async () => {
  const Person = new EntityBuilder("Person", "people", "id")
    .addColumn("id", gql.type("ID"), Number)
    .addColumn("name", gql.type("String"), String)
    .build();
  const rawQuery = vi
    .fn()
    .mockImplementation(async (sql: string) =>
      sql.includes("'missing'") ? [] : [[1, "Alice"]],
    );
  const context = vi.fn((raw: unknown): { tenant: string } => {
    if (raw !== "tenant") throw new Error("invalid context");
    return { tenant: "a" };
  });
  const query = vi.fn(
    ({
      args,
      ctx,
    }: {
      args: { id: string | number };
      ctx: { tenant: string };
    }) => {
      expect(ctx).toEqual({ tenant: "a" });
      return { where: qe.eq(qe.field("t0", "id"), qe.value(args.id)) };
    },
  );
  const app = createKataori({
    entities: { Person },
    context,
    client: { rawQuery, rawCommand: vi.fn() },
  }).entityQueryOne("person", {
    entity: "Person",
    args: { id: gql.type("ID") },
    query,
  });
  const { schema, typeDefs } = app.build();
  expect(typeDefs).toContain("person(id: ID!): Person");
  const result = await graphql({
    schema,
    source:
      'query($id:ID!){found:person(id:$id){id ...Name} missing:person(id:"missing"){id}} fragment Name on Person {name}',
    variableValues: { id: "1" },
    contextValue: "tenant",
  });
  expect(result.errors).toBeUndefined();
  expect(result.data).toEqual({
    found: { id: "1", name: "Alice" },
    missing: null,
  });
  expect(context).toHaveBeenCalledTimes(2);
  expect(query).toHaveBeenCalledTimes(2);
  expect(rawQuery.mock.calls.every(([sql]) => sql.includes("LIMIT 1"))).toBe(
    true,
  );
  rawQuery.mockClear();
  const invalid = await graphql({
    schema,
    source: '{person(id:"1"){id}}',
    contextValue: null,
  });
  expect(invalid.errors?.[0].message).toBe("invalid context");
  expect(rawQuery).not.toHaveBeenCalled();
  expect(() => app.entityQuery("person", { entity: "Person" })).toThrow(
    "Duplicate Query",
  );
  expect(() =>
    app.entityQueryOne("bad", { entity: "Missing" as never }),
  ).toThrow("Unknown entity");
});
