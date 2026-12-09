import { qe } from "@kataori/db";
import { vi } from "vitest";
import { EntityBuilder } from "../builder/EntityBuilder.js";
import { checkGQLValue, fieldInput } from "../builder/fieldInput.js";
import { gql } from "../builder/gql.js";
import { createQueryRunner } from "./QueryRunner.js";
import { QueryBuilder } from "./queryBuilder.js";

test("decodes input tuples independently for concurrent queries with context-dependent column widths", async () => {
  const parse = (value: unknown) => {
    if (typeof value !== "boolean") throw new Error("Boolean context required");
    return value;
  };
  const User = new EntityBuilder("User", "users", "id")
    .addComputedField(
      "label",
      gql.type("String"),
      [
        fieldInput.columns(
          fieldInput.withContext(parse, (expanded) =>
            expanded ? ["first", "last"] : ["first"],
          ),
          (values) => values.join(" "),
        ),
        fieldInput.column("age", Number),
      ],
      ([name, age]) => `${name}/${age + 1}`,
    )
    .build();
  const client = {
    rawCommand: vi.fn(),
    rawQuery: vi.fn(async (sql: string) => {
      await Promise.resolve();
      return (
        sql.includes("`last`")
          ? [["Alice", "Smith", "30", 1]]
          : [["Bob", "20", 2]]
      ) as never;
    }),
  };
  const runner = createQueryRunner({ User }, { client, context: parse });
  const results = await Promise.all([
    runner("User").fetch({ target: ["label"], ctx: true }),
    runner("User").fetch({ target: ["label"], ctx: false }),
  ]);
  expect(results).toEqual([
    [{ label: "Alice Smith/31" }],
    [{ label: "Bob/21" }],
  ]);
});

test.each([
  [gql.type("Int"), 2147483648],
  [gql.type("Int"), 1.5],
  [gql.type("Float"), NaN],
  [gql.type("Float"), Infinity],
  [gql.type("String"), 1],
  [gql.type("Boolean"), 0],
  [gql.type("ID"), Number.MAX_SAFE_INTEGER + 1],
  [gql.type("String", true), ["a", null]],
  [gql.type("String", true), "a"],
  [gql.type("String"), null],
] as const)("rejects invalid GraphQL values for %j", (type, value) => {
  expect(() => checkGQLValue(type, value, "User.value")).toThrow(
    "Invalid GraphQL result",
  );
});

test("keeps exact decimal strings and accepts nullable arrays without coercion", () => {
  const decimal = "9007199254740993.000000000000000001";
  expect(() =>
    checkGQLValue(gql.type("String"), decimal, "value"),
  ).not.toThrow();
  expect(() =>
    checkGQLValue(gql.type("String", true, true), null, "value"),
  ).not.toThrow();
  expect(() =>
    checkGQLValue(gql.type("ID"), "9007199254740993", "value"),
  ).not.toThrow();
});

test("validates aggregate specifications before emitting SQL, including dynamic definitions", () => {
  const builder = new EntityBuilder("Entry", "entries", "id")
    .addColumn("id", gql.type("Int"), Number)
    .addRelation("children", {
      childEntity: "Entry",
      array: true,
      condition: (parent, child) =>
        qe.eq(qe.field(parent, "id"), qe.field(child, "parent_id")),
    });
  for (const definition of [
    { op: "max" },
    { op: "sum", column: "a.b" },
    { op: "invalid", column: "id" },
  ]) {
    const Entry = builder.build();
    Entry.fields.id.aggregate = {
      relation: "children",
      ...definition,
    } as never;
    expect(() =>
      new QueryBuilder({ Entry }).compile({
        entity: "Entry",
        target: ["id"],
        ctx: {},
      }),
    ).toThrow(TypeError);
  }
  const compiled = new QueryBuilder({ Entry: builder.build() }).compile({
    entity: "Entry",
    target: ["id"],
    ctx: {},
  });
  expect(() => compiled.aggregateExpression("id")).toThrow(TypeError);
  expect(() => compiled.aggregateExpression("missing")).toThrow(TypeError);
});
