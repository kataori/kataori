import { createSqlGenerator, QExpr as qe } from "@kataori/db";
import { graphql } from "graphql";
import { vi } from "vitest";
import {
  createKataori,
  createQueryRunner,
  EntityBuilder,
  gql,
} from "../index.js";
import { buildQuery } from "./query.js";
import { QueryBuilder } from "./queryBuilder.js";

function context(value: unknown) {
  if (
    !value ||
    typeof value !== "object" ||
    !("tenant" in value) ||
    typeof value.tenant !== "string"
  )
    throw new Error("tenant required");
  return { tenant: value.tenant };
}

const Child = new EntityBuilder("Child", "children", "id")
  .scope(context, ({ ctx, field }) =>
    qe.eq(field("tenant"), qe.value(ctx.tenant)),
  )
  .softDelete("removed_at")
  .addColumn("id", gql.type("Int"), Number)
  .build();
const Parent = new EntityBuilder("Parent", "parents", "id")
  .scope(context, ({ ctx, field }) =>
    qe.eq(field("tenant"), qe.value(ctx.tenant)),
  )
  .softDelete()
  .addColumn("id", gql.type("Int"), Number)
  .addEntityField("children", Child, {
    array: true,
    condition: (p, c) => qe.eq(qe.field(p, "id"), qe.field(c, "parent_id")),
  })
  .addEntityField("other", Child, {
    array: true,
    condition: (p, c) => qe.eq(qe.field(p, "id"), qe.field(c, "parent_id")),
  })
  .addRelatedField(
    "count",
    gql.type("Int"),
    "children",
    Child,
    ["id"],
    (rows) => rows.length,
  )
  .build();
const entities = { Parent, Child };

test.each(["mysql", "postgres"] as const)(
  "%s keeps UUID comparisons native and converts UUID text searches inside sort expressions",
  (dialect) => {
    const generator = createSqlGenerator(dialect);
    const builder = new QueryBuilder(
      { ...entities, Parent: { ...Parent, uuidColumns: ["id"] } },
      generator,
    );
    const id = qe.field("t0", "id");
    const uuid = "01234567-89ab-4cde-8123-456789abcdef";
    const { query } = builder.compile({
      entity: "Parent",
      target: ["id"],
      scopes: false,
      where: qe.gte(id, qe.value(uuid)),
      sort: [
        qe.sort(
          qe.caseWhen(qe.startsWith(id, "0123"), qe.value(0), qe.value(1)),
        ),
      ],
    });
    const [select, order] = buildQuery(query, generator).split(" ORDER BY ");
    expect(select).toContain(generator.nodes.value(id) + "  >= ");
    expect(order).toContain(dialect === "mysql" ? "BIN_TO_UUID(" : " AS text)");
    expect(order).toContain("'0123%'");
  },
);

test("aggregate filters reject ordinary or unknown fields before SQL generation", () => {
  const builder = new QueryBuilder(entities);
  for (const name of ["id", "missing"]) {
    expect(() =>
      builder.compile({
        entity: "Parent",
        target: ["id"],
        scopes: false,
        where: ({ aggregate }) => qe.isNull(aggregate(name)),
      }),
    ).toThrow("Expected an aggregate field: Parent." + name);
  }
});

test("relation predicates apply child scopes without joining or selecting child rows", () => {
  const builder = new QueryBuilder(entities);
  const args = { entity: "Parent", ctx: { tenant: "a" }, target: ["id"] };
  const { query } = builder.compile({
    ...args,
    where: ({ none }) =>
      none("children", ({ field }) => qe.isNull(field("flag"))),
  });
  expect(query.join).toHaveLength(0);
  const sql = buildQuery(query);
  expect(sql).toMatch(/NOT\s*\(EXISTS/i);
  for (const column of ["tenant", "removed_at", "parent_id", "flag"])
    expect(sql).toContain("`__kataori_rel0`.`" + column + "`");
  expect(() =>
    builder.compile({ ...args, where: ({ some }) => some("missing") }),
  ).toThrow();
  expect(() =>
    builder.compile({
      ...args,
      where: ({ some }) => some("children", () => undefined as never),
    }),
  ).toThrow("where for Parent.children must return");
});

test("selective disabling preserves anonymous scopes and removes soft deletion from root and relations", () => {
  const builder = new QueryBuilder(entities);
  const args = {
    entity: "Parent",
    ctx: { tenant: "a" },
    target: ["id", "count", { name: "children", fields: () => ["id"] }],
  };
  const selected = buildQuery(
    builder.compile({ ...args, scopes: { disable: ["softDelete"] } }).query,
  );
  expect(selected).not.toContain("deleted_at");
  expect(selected).not.toContain("removed_at");
  expect(selected).toContain("`t0`.`tenant`");
  expect(selected).toContain("`t1`.`tenant`");
  for (const disable of [[], ["unknown"], ["tenant"]]) {
    const sql = buildQuery(
      builder.compile({ ...args, scopes: { disable } }).query,
    );
    expect(sql).toContain("deleted_at");
    expect(sql).toContain("removed_at");
    expect(sql).toContain("`t0`.`tenant`");
  }
});

test("named context and fixed scopes skip only matching callbacks and parsers", () => {
  const parse = vi.fn(context);
  const named = vi.fn(({ field }) => qe.eq(field("published"), qe.value(true)));
  const Record = new EntityBuilder("Record", "records", "id")
    .scope("tenant", parse, ({ ctx, field }) =>
      qe.eq(field("tenant"), qe.value(ctx.tenant)),
    )
    .scope("published", named)
    .softDelete()
    .addColumn("id", gql.type("Int"), Number)
    .build();
  const builder = new QueryBuilder({ Record });
  const compiled = builder.compile({
    entity: "Record",
    target: ["id"],
    scopes: { disable: ["tenant", "published", "published"] },
  });
  expect(parse).not.toHaveBeenCalled();
  expect(named).not.toHaveBeenCalled();
  expect(buildQuery(compiled.query)).toContain("deleted_at");
  expect(() =>
    builder.compile({
      entity: "Record",
      target: ["id"],
      scopes: { disable: ["softDelete"] },
    }),
  ).toThrow("tenant required");
  expect(() => builder.compile({ entity: "Record", target: ["id"] })).toThrow(
    "tenant required",
  );
});

test("named scope registration rejects empty/duplicate names and snapshots descriptors", () => {
  const predicate = () => qe.raw("1=1");
  const builder = new EntityBuilder("Record", "records", "id")
    .addColumn("id", gql.type("Int"), Number)
    .scope("tenant", predicate);
  expect(() => builder.scope("tenant", predicate)).toThrow(
    "Duplicate scope: Record.tenant",
  );
  expect(() => builder.scope("  ", predicate)).toThrow(
    "scope name must not be empty",
  );
  const first = builder.build();
  const descriptor = first.scopes![0];
  if (typeof descriptor === "function")
    throw new Error("Expected named descriptor");
  descriptor.name = "changed";
  expect(builder.build().scopes![0]).toMatchObject({ name: "tenant" });
  builder.softDelete();
  expect(() => builder.softDelete("removed_at")).toThrow(
    "Duplicate scope: Record.softDelete",
  );
  expect(first.scopes).toHaveLength(1);
});

test("scopes false skips all callbacks, including computed and nested relations, without mutating the builder", () => {
  const scope = vi.fn(() => {
    throw new Error("scope evaluated");
  });
  const Node = new EntityBuilder("Node", "nodes", "id")
    .scope(scope)
    .softDelete()
    .addColumn("id", gql.type("Int"), Number)
    .addEntityField("children", "Node", {
      array: true,
      condition: (p, c) => qe.eq(qe.field(p, "id"), qe.field(c, "parent_id")),
    })
    .addField(
      "count",
      gql.type("Int"),
      [{ name: "children", fields: () => ["id"] }],
      ([rows]) => (rows as unknown[]).length,
    )
    .build();
  const builder = new QueryBuilder({ Node });
  const compiled = builder.compile({
    entity: "Node",
    scopes: false,
    target: [
      "id",
      "count",
      {
        name: "children",
        fields: () => [{ name: "children", fields: () => ["id"] }],
      },
    ],
    where: ({ field }) => qe.eq(field("id"), qe.value(7)),
  });
  expect(scope).not.toHaveBeenCalled();
  expect(compiled.rootScope).toBeUndefined();
  expect(compiled.query.join).toHaveLength(2);
  const sql = buildQuery(compiled.query).replace(/\s+/g, " ");
  expect(sql).not.toContain("deleted_at");
  expect(sql).toContain("WHERE `t0`.`id` = 7");
  expect(sql).toContain("`t0`.`id` = `t1`.`parent_id`");
  expect(sql).toContain("`t1`.`id` = `t2`.`parent_id`");
  for (const scopes of [undefined, true]) {
    expect(() =>
      builder.compile({ entity: "Node", target: ["id"], scopes }),
    ).toThrow("scope evaluated");
  }
});

test("scopes false preserves runner context validation and explicit where validation", async () => {
  const provider = vi.fn();
  const runner = createQueryRunner(entities, { client: provider, context });
  await expect(
    runner("Parent").fetchOne({
      target: ["id"],
      scopes: false,
      ctx: {} as never,
    }),
  ).rejects.toThrow("tenant required");
  await expect(
    runner("Parent").fetchOne({
      target: ["id"],
      scopes: false,
      ctx: { tenant: "a" },
      where: () => undefined as never,
    }),
  ).rejects.toThrow("where must return");
  expect(provider).not.toHaveBeenCalled();
});

test.each([false, { disable: ["softDelete"] }] as const)(
  "concurrent scope options %p remain independent",
  async (scopes) => {
    const rawQuery = vi.fn().mockResolvedValue([[1]]);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider = vi
      .fn()
      .mockImplementationOnce(async () => {
        await pending;
        return { rawQuery, rawCommand: vi.fn() };
      })
      .mockResolvedValue({ rawQuery, rawCommand: vi.fn() });
    const runner = createQueryRunner(entities, { client: provider, context });
    const args = {
      entity: "Parent" as const,
      target: runner("Parent").select(["id"]),
      ctx: { tenant: "a" },
    };
    const unscoped = runner(args.entity).fetch({ ...args, scopes });
    await runner(args.entity).fetchOneOrThrow(args);
    release();
    await unscoped;
    await runner(args.entity).fetch({ ...args, scopes: true });
    expect(rawQuery.mock.calls[0][0]).toContain("deleted_at");
    expect(rawQuery.mock.calls[1][0]).not.toContain("deleted_at");
    if (scopes === false)
      expect(rawQuery.mock.calls[1][0]).not.toContain("tenant");
    else expect(rawQuery.mock.calls[1][0]).toContain("tenant");
    expect(rawQuery.mock.calls[2][0]).toContain("deleted_at");
  },
);

test("root scopes AND with OR where and child scopes apply in ON for explicit aliases and computed inputs", () => {
  const compiled = new QueryBuilder(entities).compile({
    entity: "Parent",
    alias: "p",
    ctx: { tenant: "a' OR 1=1 --" },
    target: [
      "id",
      "count",
      { name: "children", tableAlias: "c", fields: () => ["id"] },
    ],
    where: ({ field }) =>
      qe.or(qe.eq(field("id"), qe.value(1)), qe.eq(field("id"), qe.value(2))),
  });
  const sql = buildQuery(compiled.query).replace(/\s+/g, " ");
  expect(compiled.query.join).toHaveLength(1);
  expect(sql).toContain("`c`.`removed_at` IS NULL");
  expect(sql.indexOf("`c`.`removed_at` IS NULL")).toBeLessThan(
    sql.indexOf(" WHERE "),
  );
  expect(sql).toContain("`p`.`deleted_at` IS NULL");
  expect(sql).toContain("(`p`.`id` = 1 OR `p`.`id` = 2)");
  expect(sql).toContain("a\\' OR 1=1 --");
});

test.each(["batch", "joined"] as const)(
  "%s hydration reapplies root scopes and retains every child scope",
  async (relationStrategy) => {
    const rawQuery = vi.fn().mockResolvedValueOnce([[1]]);
    if (relationStrategy === "batch")
      rawQuery
        .mockResolvedValueOnce([[1, 10]])
        .mockResolvedValueOnce([[1, 20]]);
    else rawQuery.mockResolvedValueOnce([[1, 10, 20]]);
    const runner = createQueryRunner(entities, {
      client: { rawQuery, rawCommand: vi.fn() },
      context,
      relationStrategy,
    });
    const result = await runner("Parent").fetchOne({
      ctx: { tenant: "a" },
      target: [
        "id",
        { name: "children", fields: () => ["id"] },
        { name: "other", fields: () => ["id"] },
      ],
    });
    expect(result).toEqual({
      id: 1,
      children: [{ id: 10 }],
      other: [{ id: 20 }],
    });
    for (const [sql] of rawQuery.mock.calls) {
      expect(sql.replace(/\s+/g, " ")).toContain("`t0`.`tenant` = 'a'");
      expect(sql).toContain("`t0`.`deleted_at` IS NULL");
    }
    for (const [sql] of rawQuery.mock.calls.slice(1))
      expect(sql).toContain("removed_at");
  },
);

test("where receives parsed context once, follows the root alias and survives client replacement", async () => {
  const rawQuery = vi.fn().mockResolvedValue([[1]]);
  const parse = vi.fn((v: unknown) => ({
    tenant: context(v).tenant.toUpperCase(),
  }));
  const where = vi.fn(({ ctx, field }) =>
    qe.eq(field("tenant"), qe.value(ctx.tenant)),
  );
  const runner = createQueryRunner(entities, { context: parse }).withClient({
    rawQuery,
    rawCommand: vi.fn(),
  });
  await runner("Parent").fetch({
    target: ["id"],
    alias: "custom",
    ctx: { tenant: "a" },
    where,
  });
  expect(parse).toHaveBeenCalledTimes(1);
  expect(where).toHaveBeenCalledTimes(1);
  expect(where.mock.calls[0][0]).toMatchObject({
    ctx: { tenant: "A" },
    alias: "custom",
  });
  expect(rawQuery.mock.calls[0][0].replace(/\s+/g, " ")).toContain(
    "`custom`.`tenant` = 'A'",
  );
});

test("missing context in root and related scopes fails before SQL, even without runner context configuration", async () => {
  const rawQuery = vi.fn();
  const client = { rawQuery, rawCommand: vi.fn() };
  const Bare = new EntityBuilder("Bare", "parents", "id")
    .addColumn("id", gql.type("Int"), Number)
    .addEntityField("children", Child, {
      array: true,
      condition: (p, c) => qe.eq(qe.field(p, "id"), qe.field(c, "parent_id")),
    })
    .build();
  const runner = createQueryRunner({ ...entities, Bare }, { client });
  await expect(runner("Parent").fetch({ target: ["id"] })).rejects.toThrow(
    "tenant required",
  );
  await expect(
    runner("Bare").fetchOne({
      target: [{ name: "children", fields: () => ["id"] }],
    }),
  ).rejects.toThrow("tenant required");
  expect(rawQuery).not.toHaveBeenCalled();
});

test.each([undefined, null, false, Promise.resolve(qe.raw("1=1"))])(
  "invalid scope return %p fails closed",
  async (invalid) => {
    const Broken = new EntityBuilder("Broken", "broken", "id")
      .addColumn("id", gql.type("Int"), Number)
      .scope(() => invalid as never)
      .build();
    const rawQuery = vi.fn();
    const runner = createQueryRunner(
      { Broken },
      { client: { rawQuery, rawCommand: vi.fn() } },
    );
    await expect(runner("Broken").fetch({ target: ["id"] })).rejects.toThrow(
      "Scope for Broken must return a SQL condition",
    );
    expect(rawQuery).not.toHaveBeenCalled();
  },
);

test("invalid where callback return fails before SQL", async () => {
  const rawQuery = vi.fn();
  const runner = createQueryRunner(entities, {
    client: { rawQuery, rawCommand: vi.fn() },
  });
  await expect(
    runner("Parent").fetch({
      target: ["id"],
      ctx: { tenant: "a" },
      where: () => undefined as never,
    }),
  ).rejects.toThrow("where must return a SQL condition");
  expect(rawQuery).not.toHaveBeenCalled();
});

test("build snapshots scopes and scope chaining preserves field metadata", () => {
  const builder = new EntityBuilder("Entry", "entries", "id")
    .addColumn("id", gql.type("Int"), Number)
    .scope(({ field }) => qe.eq(field("visible"), qe.value(true)));
  const before = builder.build();
  const after = builder.softDelete().build();
  expect(before.scopes).toHaveLength(1);
  expect(after.scopes).toHaveLength(2);
  expect(() => builder.softDelete(" ")).toThrow("column must not be empty");
});

test("GraphQL list and single queries pass parsed context into where and mandatory scopes", async () => {
  const rawQuery = vi.fn().mockResolvedValue([[1]]);
  const parse = vi.fn(context);
  const app = createKataori({
    entities,
    client: { rawQuery, rawCommand: vi.fn() },
    context: parse,
  })
    .entityQuery("parents", {
      entity: "Parent",
      query: () => ({
        alias: "p",
        where: ({ ctx, field }) => qe.eq(field("tenant"), qe.value(ctx.tenant)),
      }),
    })
    .entityQueryOne("parent", {
      entity: "Parent",
      query: () => ({ where: ({ field }) => qe.eq(field("id"), qe.value(1)) }),
    })
    .build();
  const result = await graphql({
    schema: app.schema,
    source: "{ parents { id } parent { id } }",
    contextValue: { tenant: "a" },
  });
  expect(result.errors).toBeUndefined();
  expect(result.data).toEqual({ parents: [{ id: 1 }], parent: { id: 1 } });
  expect(parse).toHaveBeenCalledTimes(2);
  for (const [sql] of rawQuery.mock.calls) {
    expect(sql).toContain("deleted_at");
    expect(sql).toContain("tenant");
  }
});
