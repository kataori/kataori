import { QExpr as qe } from "@kataori/db";
import { column, table } from "@kataori/db/schema";
import {
  createKataori,
  createQueryRunner,
  EntityBuilder,
  type EntityPrimaryKey,
  gql,
} from "../../packages/entity/src/index.js";

const Post = new EntityBuilder("Post", "posts", "post_id")
  .addColumn("id", gql.type("Int"), Number, "post_id")
  .addColumn("title", gql.type("String"), String)
  .build();
const User = new EntityBuilder("User", "users", "id")
  .addColumn("id", gql.type("Int"), Number)
  .addColumn("name", gql.type("String"), String)
  .addEntityField("posts", Post, {
    array: true,
    condition: (u, p) => qe.eq(qe.field(u, "id"), qe.field(p, "user_id")),
  })
  .defaultSelection(["id", "name", { name: "posts", fields: ["title"] }])
  .softDelete()
  .write({ create: (data: { name: string }) => data })
  .build();
const Composite = new EntityBuilder("Composite", "members", [
  "tenant_id",
  "user_id",
])
  .addColumn("tenant", gql.type("String"), String, "tenant_id")
  .addColumn("user", gql.type("Int"), Number, "user_id")
  .defaultSelection(["tenant"])
  .build();
const Hidden = new EntityBuilder("Hidden", "hidden", "id")
  .primaryKey({
    id: (value: unknown) => {
      if (typeof value !== "bigint") throw new Error();
      return value;
    },
  })
  .addColumn("id", gql.type("String"), String)
  .defaultSelection(["id"])
  .build();
const runner = createQueryRunner({ User, Post, Composite, Hidden });
export async function findByIdTypes() {
  const users = runner("User");
  const row = await users.findById(1);
  const exact: { id: number; name: string; posts: { title: string }[] } | null =
    row;
  void exact;
  const required = await users.findByIdOrThrow(1);
  const title: string | undefined = required.posts[0]?.title;
  void title;
  const projected = await users.findByIdOrThrow(1, { target: ["name"] });
  const name: string = projected.name;
  void name;
  // @ts-expect-error override does not include default fields
  projected.id;
  // @ts-expect-error ID type is number
  users.findById("1");
  // @ts-expect-error scalar ID, not an object
  users.findById({ id: 1 });
  // @ts-expect-error null is not a primary key
  users.findById(null);
  // @ts-expect-error no default projection
  runner("Post").findById(1);
  // @ts-expect-error no default projection even when other options are present
  runner("Post").findById(1, { scopes: false });
  const post = await runner("Post").findByIdOrThrow(1, { target: ["title"] });
  const postTitle: string = post.title;
  void postTitle;
  // @ts-expect-error alias still maps to a numeric DB key
  runner("Post").findById("1", { target: ["title"] });
  // @ts-expect-error no where override
  users.findById(1, { where: qe.raw("1=1") });
  // @ts-expect-error no pagination
  users.findById(1, { offset: 1 });
  await runner("Composite").findById({ tenant_id: "t", user_id: 1 });
  // @ts-expect-error missing component
  runner("Composite").findById({ user_id: 1 });
  // @ts-expect-error output field aliases are not key column names
  runner("Composite").findById({ tenant: "t", user: 1 });
  // @ts-expect-error wrong component type
  runner("Composite").findById({ tenant_id: "t", user_id: "1" });
  // @ts-expect-error extra component
  runner("Composite").findById({ tenant_id: "t", user_id: 1, other: 2 });
  await runner("Hidden").findById(9007199254740993n);
  // @ts-expect-error explicit key parser takes precedence over subsequent read field
  runner("Hidden").findById("9007199254740993");
  const key: EntityPrimaryKey<typeof Composite> = {
    tenant_id: "t",
    user_id: 1,
  };
  void key;
  const typed = createQueryRunner(
    { User, Post },
    { context: (_raw: unknown) => ({ tenant: 1 }) },
  )("User");
  // @ts-expect-error standalone context required
  typed.findById(1);
  // @ts-expect-error standalone context required with explicit target
  typed.findById(1, { target: ["name"] });
  await typed.findById(1, { ctx: { tenant: 1 } });
  await typed.findByIdOrThrow(1, { ctx: { tenant: 1 }, target: ["name"] });
  const app = createKataori({
    entities: { User, Post },
    context: (_raw: unknown) => ({ tenant: 1 }),
  });
  await app.run({ tenant: 1 }, () => app.runner("User").findById(1));
}
new EntityBuilder("Bad", "bad", "id")
  .addColumn("id", gql.type("Int"), Number)
  // @ts-expect-error unknown root field
  .defaultSelection(["missing"]);
const Bad = new EntityBuilder("Bad", "bad", "id")
  .addColumn("id", gql.type("Int"), Number)
  .addEntityField("post", "Post", { condition: () => qe.raw("1=1") })
  .defaultSelection([{ name: "post", fields: ["missing"] }])
  .build();
// @ts-expect-error related fields are validated against the registry
createQueryRunner({ Bad, Post });
// @ts-expect-error every primary column needs a parser
new EntityBuilder("Bad", "bad", ["a", "b"]).primaryKey({ a: Number });
// @ts-expect-error unrelated columns cannot define a primary-key parser
new EntityBuilder("Bad", "bad", "id").primaryKey({ id: Number, other: String });

export function lookupOptionVariables() {
  const users = runner("User");
  const wrong = { target: ["unknown"], scopes: false as const };
  // @ts-expect-error an invalid target cannot fall back to the default overload via a variable
  users.findById(1, wrong);
  const optional: { target?: readonly ["id"]; scopes: false } = {
    scopes: false,
  };
  // @ts-expect-error optional target cannot claim that all default fields will be selected
  users.findByIdOrThrow(1, optional);
}

const keyTable = table(
  "typed_keys",
  { tenant: column.integer(), sequence: column.bigint() },
  { primaryKey: ["tenant", "sequence"] },
);
const Bound = new EntityBuilder("Bound", keyTable.name, ["tenant", "sequence"])
  .primaryKey({
    tenant: keyTable.columns.tenant,
    sequence: {
      column: keyTable.columns.sequence,
      parse: (id: string) => BigInt(id),
    },
  })
  .addColumn("sequence", gql.type("String"), String)
  .defaultSelection(["sequence"])
  .build();
const bound = createQueryRunner({ Bound })("Bound");
void bound.findByIds([{ tenant: 2, sequence: "9007199254740993" }]);
const input: EntityPrimaryKey<typeof Bound> = { tenant: 2, sequence: "3" };
void input;
// @ts-expect-error An integer column defaults to number input.
void bound.findById({ tenant: "2", sequence: "3" });
// @ts-expect-error The adapter takes string input even though it produces bigint.
void bound.findById({ tenant: 2, sequence: 3n });
new EntityBuilder("Bad", "bad", "id").primaryKey({
  // @ts-expect-error Array columns cannot be primary keys.
  id: column.array(column.integer()),
});
// @ts-expect-error Structured JSON columns cannot be primary keys.
new EntityBuilder("Bad", "bad", "id").primaryKey({ id: column.jsonb() });
