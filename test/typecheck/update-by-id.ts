import { QExpr as qe } from "@kataori/db";
import {
  createKataori,
  createQueryRunner,
  EntityBuilder,
  type EntityPrimaryKeyData,
  gql,
  type UpdateArgs,
  type UpdateWhereArgs,
} from "../../packages/entity/src/index.js";

const User = new EntityBuilder("User", "users", "user_id")
  .addColumn("id", gql.type("Int"), Number, "user_id")
  .write({ update: (data: { name: string }) => data })
  .build();
const Composite = new EntityBuilder("Composite", "members", ["tenant_id", "id"])
  .addColumn("tenant", gql.type("String"), String, "tenant_id")
  .primaryKey({
    tenant_id: String,
    id: (raw: unknown) => {
      if (typeof raw !== "bigint") throw new Error();
      return raw;
    },
  })
  .write({ update: (data: { active: boolean }) => data })
  .build();
const ReadOnly = new EntityBuilder("ReadOnly", "rows", "id").build();
const entities = { User, Composite, ReadOnly };
const users = createQueryRunner(entities)("User");
void users.update({ data: { user_id: 1, name: "A" } });
void users.updateWhere({ data: { name: "A" }, where: qe.raw("1=1") });
// @ts-expect-error primary key is required
void users.update({ data: { name: "A" } });
// @ts-expect-error DB key, not output field alias
void users.update({ data: { id: 1, name: "A" } });
// @ts-expect-error wrong primary key type
void users.update({ data: { user_id: "1", name: "A" } });
// @ts-expect-error null is not a primary key
void users.update({ data: { user_id: null, name: "A" } });
// @ts-expect-error mapped update input remains required
void users.update({ data: { user_id: 1 } });
// @ts-expect-error update does not accept where
void users.update({ data: { user_id: 1, name: "A" }, where: qe.raw("1=1") });
// @ts-expect-error updateWhere still requires where
void users.updateWhere({ data: { name: "A" } });
const composite = createQueryRunner(entities)("Composite");
void composite.update({ data: { tenant_id: "t", id: 1n, active: true } });
// @ts-expect-error every primary key column is required
void composite.update({ data: { id: 1n, active: true } });
// @ts-expect-error primary key parser type is retained
void composite.update({ data: { tenant_id: "t", id: 1, active: true } });
// @ts-expect-error no update handler
void createQueryRunner(entities)("ReadOnly").update({ data: { id: 1 } });
const typed = createQueryRunner(entities, {
  context: (_raw: unknown) => ({ tenant: 1 }),
});
// @ts-expect-error standalone context required
void typed("User").update({ data: { user_id: 1, name: "A" } });
void typed("User").update({
  ctx: { tenant: 1 },
  data: { user_id: 1, name: "A" },
});
const app = createKataori({ entities });
void app.run({}, () =>
  app.runner("User").update({ data: { user_id: 1, name: "A" } }),
);
const update: UpdateArgs<typeof entities, "User"> = {
  data: { user_id: 1, name: "A" },
};
const conditional: UpdateWhereArgs<typeof entities, "User"> = {
  data: { name: "A" },
  where: qe.raw("1=1"),
};
const key: EntityPrimaryKeyData<typeof Composite> = { tenant_id: "t", id: 1n };
void [update, conditional, key];
