import { column, table, uuid } from "@kataori/db/schema";
import { GraphQLScalarType, graphql, parse, subscribe } from "graphql";
import { vi } from "vitest";
import { createKataori, entityFromTable, globalId, gql } from "./index.js";

test("global IDs distinguish Entity types and reject wrong types, malformed and noncanonical inputs", () => {
  const id = uuid.v4();
  const user = globalId.encode("user", id);
  expect(user).toBe(`user:${id}`);
  expect(globalId.encode("post", id)).toBe(`post:${id}`);
  expect(globalId.decode(globalId.encode("user", "a:/雪%"), "user")).toBe(
    "a:/雪%",
  );
  expect(globalId.decode(user, "user")).toBe(id);
  expect(globalId.parse(user)).toEqual({ prefix: "user", id });
  expect(() => globalId.decode(user, "post")).toThrow("Expected post");
  expect(globalId.decode(globalId.encode("user", 123n), "user")).toBe("123");
  for (const value of [
    null,
    "",
    id,
    user + "=",
    "user:",
    "User:1",
    "user:a:b",
    "user:%zz",
    "user:%41",
    Buffer.from('[2,"User","1"]').toString("base64url"),
    Buffer.from('[1, "User", "1"]').toString("base64url"),
    "a".repeat(5000),
  ])
    expect(() => globalId.parse(value)).toThrow();
  expect(() => globalId.encode("user", Number.MAX_SAFE_INTEGER + 1)).toThrow();
  expect(() => globalId.encode("__User", id)).toThrow();
});

test("GraphQL encodes IDs at serialization while runner keeps the raw UUID; decoding enforces Entity type", async () => {
  const id = uuid.v7();
  const users = table(
    "users",
    { id: column.uuidv7(), name: column.varchar(50) },
    { primaryKey: ["id"] },
  );
  const UserID = gql.globalId("User", "user");
  const User = entityFromTable("User", users, ["id", "name"])
    .globalId("id", UserID)
    .defaultSelection(["id", "name"])
    .build();
  const rawQuery = vi.fn().mockResolvedValue([[id, "Alice"]]);
  const app = createKataori({
    types: [UserID],
    entities: { User },
    client: { rawQuery, rawCommand: vi.fn() },
  });
  app.query("user", {
    args: { id: gql.type(UserID) },
    type: gql.type("User", false, true),
    resolve: ({ params, runner }) => runner("User").findById(params.id),
  });
  const { schema, typeDefs } = app.build();
  expect(typeDefs).toContain("id: ID!");
  expect(await app.run({}, () => app.runner("User").findById(id))).toEqual({
    id,
    name: "Alice",
  });
  const result = await graphql({
    schema,
    source: "query($id:UserID!) { user(id:$id) { id name } }",
    variableValues: { id: globalId.encode("user", id) },
    contextValue: {},
  });
  expect(result.errors).toBeUndefined();
  expect(result.data?.user).toEqual({
    id: globalId.encode("user", id),
    name: "Alice",
  });
  rawQuery.mockClear();
  const wrong = await graphql({
    schema,
    source: "query($id:UserID!) { user(id:$id) { id } }",
    variableValues: { id: globalId.encode("post", id) },
    contextValue: {},
  });
  expect(wrong.errors?.[0].message).toMatch(/Expected user/);
  expect(rawQuery).not.toHaveBeenCalled();
});

test("registered codecs handle nested inputs, optional lists and subscription events", async () => {
  const PublicUserID = gql.defineScalar("PublicUserID", {
    validate: (id): id is string => typeof id === "string" && id.length > 0,
    decode: (input) => {
      if (typeof input !== "string" || !input.startsWith("user:"))
        throw new Error("Expected user prefix");
      return input.slice(5);
    },
    encode: (id) => "user:" + id,
  });
  const ids = gql.type(PublicUserID, true, true);
  const Input = gql.defineType(
    { name: "UserFilter", type: "input", fields: { ids } },
    (input): input is { ids?: string[] | null } =>
      typeof input === "object" && input !== null,
  );
  const Result = gql.defineType(
    { name: "Matches", type: "object", fields: { ids } },
    (result): result is { ids: string[] | null } =>
      typeof result === "object" && result !== null,
  );
  const guard = vi.fn(() => true);
  const app = createKataori({
    entities: {},
    types: [Input, Result, PublicUserID],
  })
    .query("ready", { type: gql.type("Boolean"), resolve: () => true })
    .mutation("match", {
      type: gql.type(Result),
      args: { filter: gql.type(Input) },
      decode: ({ filter }) => filter.ids ?? null,
      guards: [guard],
      resolve: ({ params }) => ({ ids: params }),
    })
    .subscription("changed", {
      type: gql.type(PublicUserID),
      args: { id: gql.type(PublicUserID) },
      async *subscribe({ args }) {
        yield args.id + "-next";
      },
    });
  const { schema } = app.build();
  for (const ids of [["user:a", "user:b"], [], null, undefined]) {
    const response = await graphql({
      schema,
      source: "mutation($f: UserFilter!){match(filter:$f){ids}}",
      variableValues: { f: ids === undefined ? {} : { ids } },
    });
    expect(response.errors).toBeUndefined();
    expect(response.data?.match).toEqual({ ids: ids ?? null });
    expect(guard).toHaveBeenLastCalledWith(
      expect.objectContaining({
        params: ids?.map((id) => id.slice(5)) ?? null,
      }),
    );
  }
  for (const bad of ["post:1", "user:"]) {
    const response = await graphql({
      schema,
      source: `mutation {match(filter:{ids:["${bad}"]}){ids}}`,
    });
    expect(response.errors).toHaveLength(1);
  }
  expect(guard).toHaveBeenCalledTimes(4);

  const stream = await subscribe({
    schema,
    document: parse('subscription {changed(id:"user:42")}'),
  });
  if (!(Symbol.asyncIterator in stream))
    throw new Error("Expected subscription stream");
  const events = [];
  for await (const event of stream) events.push(event);
  expect(events).toEqual([{ data: { changed: "user:42-next" } }]);
  expect(() =>
    createKataori({
      entities: {},
      types: [PublicUserID],
      scalars: [new GraphQLScalarType({ name: PublicUserID.name })],
    }).build(),
  ).toThrow(/Duplicate scalar/);
});

test("globalId changes only the GraphQL type for integer fields and preserves nulls", async () => {
  const source = table(
    "users",
    { id: column.integer(), optional: column.varchar(20).nullable() },
    { primaryKey: ["id"] },
  );
  const builder = entityFromTable("User", source, ["id", "optional"]);
  const before = builder.build();
  const UserID = gql.globalId("User", "user");
  const User = builder
    .globalId("id", UserID)
    .globalId("optional", UserID)
    .build();
  expect(before.fields.id.globalId).toBeUndefined();
  expect(User.fields.id.type.name).toBe("Int");
  const app = createKataori({ entities: { User } }).query("user", {
    type: gql.type("User"),
    resolve: () => ({ id: 1, optional: null }),
  });
  const { schema, typeDefs } = app.build();
  expect(typeDefs).toContain("id: ID!");
  const result = await graphql({
    schema,
    source: "{ user { id optional } }",
    contextValue: {},
  });
  expect(result.errors).toBeUndefined();
  expect(result.data?.user).toEqual({
    id: globalId.encode("user", 1),
    optional: null,
  });
});

test("bigint IDs round-trip canonical decimal strings and reject invalid public and local values", () => {
  const OrderID = gql.bigintId("Order", "ord");
  const scalar = OrderID.implementation;
  expect(OrderID.encode("9007199254740993")).toBe("ord_9007199254740993");
  expect(OrderID.decode("ord_9007199254740993")).toBe("9007199254740993");
  for (const id of [
    "0",
    "1",
    "9007199254740992",
    "9007199254740993",
    "9223372036854775807",
  ]) {
    expect(scalar.parseValue(`ord_${id}`)).toBe(id);
    expect(scalar.serialize(id)).toBe(`ord_${id}`);
  }
  for (const id of [
    "",
    "00",
    "01",
    "-1",
    "+1",
    "1.0",
    "1e3",
    " 1",
    "1\n",
    "１",
    "9223372036854775808",
    "9".repeat(100),
  ]) {
    expect(() => scalar.parseValue(`ord_${id}`)).toThrow();
    expect(() => scalar.serialize(id)).toThrow();
  }
  for (const id of ["order_1", "ord:1", "1", null, 1, 1n]) {
    expect(() => scalar.parseValue(id)).toThrow();
  }
  expect(() => scalar.serialize(Number.MAX_SAFE_INTEGER + 1)).toThrow();
  expect(() => gql.bigintId("__Order", "ord")).toThrow();
  expect(() => gql.bigintId("Order", "Ord")).toThrow();
});

test("bigint ID arguments decode before lookup and selected BIGINT fields serialize exactly once", async () => {
  const OrderID = gql.bigintId("Order", "ord");
  const orders = table(
    "orders",
    {
      id: column.bigint(),
      previous: column.bigint().nullable(),
    },
    { primaryKey: ["id"] },
  );
  const Order = entityFromTable("Order", orders, ["id", "previous"])
    .globalId("id", OrderID)
    .globalId("previous", OrderID)
    .build();
  const id = "9007199254740993";
  const lookup = vi.fn((id: string) => ({ id, previous: null }));
  const app = createKataori({ entities: { Order }, types: [OrderID] }).query(
    "order",
    {
      args: { id: gql.type(OrderID) },
      type: gql.type("Order"),
      resolve: ({ params }) => lookup(params.id),
    },
  );
  const { schema, typeDefs } = app.build();
  expect(typeDefs).toContain("id: OrderID!");
  expect(typeDefs).toContain("previous: OrderID");
  const source = "query ($id: OrderID!) { order(id: $id) { id previous } }";
  for (const request of [
    { source, variableValues: { id: "ord_" + id } },
    { source: `{ order(id: "ord_${id}") { id previous } }` },
  ]) {
    const result = await graphql({ schema, ...request });
    expect(result.errors).toBeUndefined();
    expect(result.data?.order).toEqual({ id: "ord_" + id, previous: null });
    expect(lookup).toHaveBeenLastCalledWith(id);
  }
  lookup.mockClear();
  for (const request of [
    { source, variableValues: { id: "user_1" } },
    { source: "{ order(id: 1) { id } }" },
    { source: "{ order(id: ord_1) { id } }" },
  ]) {
    expect((await graphql({ schema, ...request })).errors).toHaveLength(1);
  }
  expect(lookup).not.toHaveBeenCalled();
});
