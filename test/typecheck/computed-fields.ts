import { QExpr } from "@kataori/db";
import {
  createQueryRunner,
  EntityBuilder,
  fieldInput,
  gql,
} from "../../packages/entity/src/index.js";

const condition = (p: string, c: string) =>
  QExpr.eq(QExpr.field(p, "id"), QExpr.field(c, "owner_id"));
export async function computedChecks() {
  const User = new EntityBuilder("User", "users", "id")
    .addComputedField(
      "age",
      gql.type("Int"),
      [fieldInput.column("age", Number)],
      ([age]) => age,
    )
    .addComputedField(
      "name",
      gql.type("String"),
      [fieldInput.column("name", String)],
      ([name]) => name,
    )
    .build();
  const Parent = new EntityBuilder("Parent", "parents", "id")
    .addEntityField("user", User, { condition })
    .addEntityField("users", User, { condition, array: true })
    .addAggregateField(
      "maxAge",
      gql.type("Int", false, true),
      { relation: "users", op: "max", column: "age" },
      (value) => (value === null ? null : Number(value)),
    )
    .addRelatedField(
      "age",
      gql.type("Int", false, true),
      "user",
      User,
      ["age"],
      (user) => user?.[0] ?? null,
    )
    .addRelatedField(
      "total",
      gql.type("Int"),
      "users",
      User,
      ["age"],
      (users) => users.reduce((sum, [age]) => sum + age, 0),
    )
    .build();
  new EntityBuilder("Bad", "bad", "id").addComputedField(
    "bad",
    gql.type("Int"),
    [fieldInput.column("age", Number)],
    // @ts-expect-error string resolver does not match Int
    () => "wrong",
  );
  const b = new EntityBuilder("Bad", "bad", "id").addEntityField("user", User, {
    condition,
  });
  // @ts-expect-error unknown relation
  b.addRelatedField("bad", gql.type("Int"), "missing", User, ["age"], () => 1);
  b.addAggregateField(
    "count",
    gql.type("Int"),
    // @ts-expect-error unknown aggregate relation
    { relation: "missing", op: "count" },
    Number,
  );
  b.addAggregateField(
    "max",
    gql.type("Int"),
    // @ts-expect-error maximum needs a physical column
    { relation: "user", op: "max" },
    Number,
  );
  // @ts-expect-error unknown child field
  b.addRelatedField("bad", gql.type("Int"), "user", User, ["missing"], () => 1);
  b.addRelatedField(
    "bad",
    gql.type("Int"),
    "user",
    User,
    ["age"],
    // @ts-expect-error nullable single relation must be checked
    (user) => user[0],
  );
  const Other = new EntityBuilder("Other", "other", "id")
    .addField("age", gql.type("Int"))
    .build();
  // @ts-expect-error target entity must match the relation
  b.addRelatedField("bad", gql.type("Int"), "user", Other, ["age"], () => 1);
  const parseContext = (value: unknown): { tenant: string } => {
    if (
      !value ||
      typeof value !== "object" ||
      !("tenant" in value) ||
      typeof value.tenant !== "string"
    )
      throw new Error("tenant required");
    return { tenant: value.tenant };
  };
  const runner = createQueryRunner({ User, Parent }, { context: parseContext });
  // @ts-expect-error typed context is required
  runner("Parent").fetch({ target: [] });
  // @ts-expect-error wrong context property type
  runner("Parent").fetch({ target: [], ctx: { tenant: 1 } });
  const page = await runner("Parent").fetchCursorPage({
    ctx: { tenant: "t" },
    limit: 2,
    target: ["maxAge"],
    orderBy: [{ field: "maxAge" }],
  });
  const maxAge: number | null = page.items[0].maxAge;
  void maxAge;
  runner("Parent").fetchCursorPage({
    ctx: { tenant: "t" },
    limit: 2,
    target: [],
    // @ts-expect-error only database aggregate fields are sortable by field name
    orderBy: [{ field: "total" }],
  });
  const result = await runner("Parent").fetch({
    ctx: { tenant: "t" },
    target: [
      "total",
      { name: "users", fields: (ctx) => (ctx.tenant ? ["age"] : ["name"]) },
    ],
  });
  const total: number = result[0].total;
  void total;
}
