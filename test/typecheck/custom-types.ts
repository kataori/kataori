import { QExpr } from "@kataori/db";
import {
  createQueryRunner,
  EntityBuilder,
  fieldInput,
  GQLBuilder,
  type GQLValue,
  gql,
} from "../../packages/entity/src/index.js";

class Money {
  constructor(readonly amount: string) {}
}
const MoneyType = gql.defineType(
  { name: "Money", type: "scalar" },
  (value): value is Money => value instanceof Money,
);
const State = gql.defineType(
  { name: "State", type: "enum", values: ["OPEN", "CLOSED"] },
  (v): v is "OPEN" | "CLOSED" => v === "OPEN" || v === "CLOSED",
);
const Label = gql.defineType(
  { name: "Label", type: "object", fields: { text: gql.type("String") } },
  (v): v is { text: string } =>
    typeof v === "object" &&
    v !== null &&
    "text" in v &&
    typeof v.text === "string",
);
const schema = new GQLBuilder().addType(MoneyType).addType(State, Label);
const money = gql.type(MoneyType);
const list = schema.type("Money", true, true);
const validList: GQLValue<typeof list> = [new Money("1")];
const nullList: GQLValue<typeof list> = null;
// @ts-expect-error non-null list members
const badList: GQLValue<typeof list> = [null];
// @ts-expect-error cannot replace Money with a number
const badMoney: GQLValue<typeof money> = 1;
void [validList, nullList, badList, badMoney];
const builder = new EntityBuilder("Invoice", "invoices", "id");
builder.addComputedField(
  "bad",
  money,
  [],
  // @ts-expect-error custom scalar rejects unrelated return type
  () => 1,
);
builder.addComputedField(
  "bad",
  schema.type("Money"),
  [],
  // @ts-expect-error registered name retains custom value type
  () => "wrong",
);
builder.addComputedField(
  "bad",
  schema.type("Int"),
  [],
  // @ts-expect-error builtin through GQLBuilder also retains its literal type
  () => "wrong",
);
builder.addComputedField(
  "bad",
  gql.type(State),
  [],
  // @ts-expect-error invalid enum value
  () => "UNKNOWN",
);
builder.addComputedField(
  "bad",
  schema.type("Label"),
  [],
  // @ts-expect-error invalid object shape
  () => ({ text: 1 }),
);
const Invoice = builder
  .addComputedField(
    "amount",
    schema.type("Money"),
    [fieldInput.column("amount", String)],
    ([value]) => new Money(value),
  )
  .addComputedField("amounts", list, [], (): Money[] | null => null)
  .addComputedField(
    "state",
    gql.type(State),
    [],
    (): "OPEN" | "CLOSED" => "OPEN",
  )
  .addComputedField("label", gql.type(Label), [], () => ({ text: "invoice" }))
  .build();
const Customer = new EntityBuilder("Customer", "customers", "id")
  .addEntityField("invoices", Invoice, {
    array: true,
    condition: (p, c) =>
      QExpr.eq(QExpr.field(p, "id"), QExpr.field(c, "customer_id")),
  })
  .addRelatedField(
    "total",
    schema.type("Money"),
    "invoices",
    Invoice,
    ["amount"],
    (rows) => new Money(rows.map(([value]) => value.amount).join("+")),
  )
  .build();
const full = schema.addEntity(Invoice, Customer);
builder.addComputedField(
  "afterEntity",
  full.type("Money"),
  [],
  // @ts-expect-error registry survives addEntity
  () => 1,
);
export async function customTypeChecks() {
  const rows = await createQueryRunner(full.entities)("Customer").fetch({
    target: [
      "total",
      {
        name: "invoices",
        fields: () => ["amount", "amounts", "state", "label"],
      },
    ],
  });
  const total: Money = rows[0].total;
  const nested: Money = rows[0].invoices[0].amount;
  const amounts: Money[] | null = rows[0].invoices[0].amounts;
  const state: "OPEN" | "CLOSED" = rows[0].invoices[0].state;
  const label: { text: string } = rows[0].invoices[0].label;
  // @ts-expect-error returned Money is not a number
  const wrong: number = rows[0].total;
  void [total, nested, amounts, state, label, wrong];
}
