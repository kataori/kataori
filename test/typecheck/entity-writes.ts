import { QExpr as qe } from "@kataori/db";
import {
  createKataori,
  createQueryRunner,
  EntityBuilder,
  type EntityWriteInput,
  gql,
} from "../../packages/entity/src/index.js";

const User = new EntityBuilder("User", "users", "id")
  .write({
    create: (data: { name: string; age: number }) => ({
      name: data.name,
      age: data.age,
    }),
    update: (data: { name: string }) => ({ name: data.name }),
  })
  .addColumn("id", gql.type("Int"), Number)
  .addColumn("name", gql.type("String"), String, {
    column: "display_name",
    check: (value, { operation }) =>
      operation === "update" || typeof value === "string",
  })
  .check(async (values, { getValues }) => {
    const pair = await getValues("display_name", "age");
    // @ts-expect-error this column was not requested
    void pair.id;
    // @ts-expect-error the write snapshot is read-only
    values.age = 2;
    return values.age === undefined || typeof values.age === "number";
  })
  .addField("legacy", gql.type("String"))
  .addComputedField("computed", gql.type("Int"), [], () => 1)
  .addEntityField("parent", "User", {
    condition: (a, b) => qe.eq(qe.field(a, "parent_id"), qe.field(b, "id")),
  })
  .softDelete()
  .build();
const ReadOnly = new EntityBuilder("ReadOnly", "users", "id")
  .addColumn("id", gql.type("Int"), Number)
  .build();
const runner = createQueryRunner(
  { User, ReadOnly },
  { context: (_raw: unknown) => ({ tenant: 1 }) },
);
const where = ({
  field,
}: {
  field: (key: string) => ReturnType<typeof qe.field>;
}) => qe.eq(field("id"), qe.value(1));
const input: EntityWriteInput<typeof User, "create"> = {
  name: "Alice",
  age: 21,
};
void runner("User").create({ ctx: { tenant: 1 }, data: input });
void runner("User").updateWhere({
  ctx: { tenant: 1 },
  data: { name: "Bob" },
  where,
});
void runner("User").create({
  ctx: { tenant: 1 },
  // @ts-expect-error missing create input field
  data: { name: "Alice" },
});
void runner("User").updateWhere({
  ctx: { tenant: 1 },
  // @ts-expect-error wrong input type
  data: { name: 1 },
  where,
});
void runner("User").updateWhere({
  ctx: { tenant: 1 },
  // @ts-expect-error computed output is not writable
  data: { name: "A", computed: 1 },
  where,
});
// @ts-expect-error updateWhere requires where
void runner("User").updateWhere({ ctx: { tenant: 1 }, data: { name: "A" } });
// @ts-expect-error standalone typed runner requires context
void runner("User").create({ data: input });
// @ts-expect-error no write definition
void runner("ReadOnly").create({ ctx: { tenant: 1 }, data: {} });
// @ts-expect-error unknown entity
void runner("Missing").create({ ctx: { tenant: 1 }, data: input });
void runner("User").create({
  ctx: { tenant: 1 },
  data: input,
  // @ts-expect-error scopes cannot filter inserts
  scopes: false,
});
const app = createKataori({
  entities: { User },
  context: (_raw: unknown) => ({ tenant: 1 }),
});
void app.run({ tenant: 1 }, async () => {
  const result = await app.runner("User").create({ data: input });
  const count: number = result.affectedRows;
  void count;
  await app.runner("User").updateWhere({ data: { name: "B" }, where });
});
const InsertOnly = new EntityBuilder("InsertOnly", "users", "id")
  .addColumn("id", gql.type("Int"), Number)
  .write({ create: (data: { id: number }) => data })
  .build();
void createQueryRunner({ InsertOnly })("InsertOnly").updateWhere({
  // @ts-expect-error only create enabled
  data: { id: 1 },
  where,
});
