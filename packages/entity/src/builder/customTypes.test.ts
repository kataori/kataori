import { buildSchema, graphql, validateSchema } from "graphql";
import { vi } from "vitest";
import { createQueryRunner } from "../runner/QueryRunner.js";
import { EntityBuilder } from "./EntityBuilder.js";
import { checkGQLValue, fieldInput } from "./fieldInput.js";
import { GQLBuilder } from "./GQLBuilder.js";
import { gql } from "./gql.js";

class Money {
  constructor(readonly amount: string) {}
}
const MoneyType = gql.defineType(
  { type: "scalar", name: "Money" },
  (value): value is Money => value instanceof Money,
);
const State = gql.defineType(
  { type: "enum", name: "State", values: ["OPEN", "CLOSED"] },
  (value): value is "OPEN" | "CLOSED" => value === "OPEN" || value === "CLOSED",
);
const Label = gql.defineType(
  { type: "object", name: "Label", fields: { text: gql.type("String") } },
  (value): value is { text: string } =>
    value !== null &&
    typeof value === "object" &&
    "text" in value &&
    typeof value.text === "string",
);

test("custom scalar, enum and object definitions retain validators through registration and entity addition", async () => {
  const schema = new GQLBuilder().addType(MoneyType, State, Label);
  const Invoice = new EntityBuilder("Invoice", "invoices", "id")
    .addComputedField(
      "amount",
      schema.type("Money"),
      [fieldInput.column("amount", String)],
      ([amount]) => new Money(amount),
    )
    .addComputedField("state", gql.type(State), [], () => "OPEN" as const)
    .addComputedField("label", gql.type(Label), [], () => ({ text: "invoice" }))
    .build();
  const full = schema.addEntity(Invoice);
  expect(full.type("Money").validate).toBe(MoneyType.validate);
  const client = {
    rawCommand: vi.fn(),
    rawQuery: vi
      .fn()
      .mockResolvedValue([["9007199254740993.000000000000000001", 1]]),
  };
  const rows = await createQueryRunner(full.entities, { client })(
    "Invoice",
  ).fetch({
    target: ["amount", "state", "label"],
  });
  expect(rows).toEqual([
    {
      amount: new Money("9007199254740993.000000000000000001"),
      state: "OPEN",
      label: { text: "invoice" },
    },
  ]);
  expect(rows[0].amount).toBeInstanceOf(Money);
  const graph = buildSchema(
    full.addQuery("invoice", full.type("Invoice")).toString(),
  );
  expect(validateSchema(graph)).toEqual([]);
  const response = await graphql({
    schema: graph,
    source: "{ invoice { state label { text } } }",
    rootValue: { invoice: rows[0] },
  });
  expect(response.errors).toBeUndefined();
  expect(response.data).toEqual({
    invoice: { state: "OPEN", label: { text: "invoice" } },
  });
});

test("validates custom values, nullable lists and each list element without conversion", () => {
  const schema = new GQLBuilder().addType(MoneyType);
  const list = schema.type("Money", true, true);
  const money = new Money("0.01");
  for (const value of [null, [], [money]])
    expect(() => checkGQLValue(list, value, "Invoice.amounts")).not.toThrow();
  for (const value of [undefined, money, [null], ["0.01"], [money, 1]])
    expect(() => checkGQLValue(list, value, "Invoice.amounts")).toThrow(
      "Invoice.amounts",
    );
  expect(() =>
    checkGQLValue(gql.type(State), "UNKNOWN", "Invoice.state"),
  ).toThrow("Invoice.state");
  expect(() =>
    checkGQLValue(gql.type(Label), { text: 1 }, "Invoice.label"),
  ).toThrow("Invoice.label");
  expect(() =>
    checkGQLValue(gql.type(MoneyType), null, "Invoice.amount"),
  ).toThrow();
});

test("rejects invalid custom values returned by a resolver at runtime", async () => {
  const Invoice = new EntityBuilder("Invoice", "invoices", "id")
    .addComputedField(
      "amount",
      gql.type(MoneyType),
      [],
      () => "not money" as unknown as Money,
    )
    .build();
  const client = {
    rawCommand: vi.fn(),
    rawQuery: vi.fn().mockResolvedValue([[1]]),
  };
  await expect(
    createQueryRunner(
      { Invoice },
      { client },
    )("Invoice").fetch({
      target: ["amount"],
    }),
  ).rejects.toThrow("Invoice.amount");
});

test("custom definitions stay local and a duplicate registration is atomic", () => {
  const builder = new GQLBuilder();
  expect(() => builder.addType(MoneyType, MoneyType)).toThrow("already");
  expect(() => builder.type("Money")).toThrow("not exists");
  const other = gql.defineType(
    { type: "scalar", name: "Money" },
    (v): v is string => typeof v === "string",
  );
  const first = builder.addType(MoneyType).type("Money");
  const second = new GQLBuilder().addType(other).type("Money");
  expect(() => checkGQLValue(first, "1", "amount")).toThrow();
  expect(() => checkGQLValue(second, "1", "amount")).not.toThrow();
});

test("accepts typed input and union definitions alongside typed objects", () => {
  const Filter = gql.defineType(
    { name: "Filter", type: "input", fields: { text: gql.type("String") } },
    Label.validate,
  );
  const Result = gql.defineType(
    { name: "Result", type: "union", types: [gql.type(Label)] },
    Label.validate,
  );
  const schema = new GQLBuilder().addType(Label, Filter, Result);
  const graph = buildSchema(
    schema
      .addQuery("search", schema.type("Result"), {
        filter: schema.type("Filter"),
      })
      .toString(),
  );
  expect(validateSchema(graph)).toEqual([]);
  expect(() =>
    checkGQLValue(gql.type(Result), { text: "found" }, "result"),
  ).not.toThrow();
  expect(() =>
    checkGQLValue(gql.type(Filter), { text: 1 }, "filter"),
  ).toThrow();
});

test.each(["Int", "String", "__private", "bad-name", ""])(
  "rejects custom type name %s",
  (name) => {
    expect(() =>
      gql.defineType(
        { name, type: "scalar" },
        (v): v is string => typeof v === "string",
      ),
    ).toThrow("Invalid custom type name");
  },
);
