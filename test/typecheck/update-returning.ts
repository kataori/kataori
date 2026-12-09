import type { CommandResponse } from "@kataori/db";
import { QExpr as qe } from "@kataori/db";
import {
  createKataori,
  createQueryRunner,
  EntityBuilder,
  gql,
  type UpdateReturningArgs,
} from "../../packages/entity/src/index.js";

const Post = new EntityBuilder("Post", "posts", "id")
  .addColumn("id", gql.type("Int"), Number)
  .addColumn("title", gql.type("String"), String)
  .build();
const User = new EntityBuilder("User", "users", "id")
  .addColumn("id", gql.type("Int"), Number)
  .addColumn("name", gql.type("String"), String)
  .addEntityField("posts", Post, {
    array: true,
    condition: (u, p) => qe.eq(qe.field(u, "id"), qe.field(p, "user_id")),
  })
  .write({ update: (data: { name: string }) => data })
  .build();
const entities = { User, Post };
const users = createQueryRunner(entities)("User");
export async function returningTypes() {
  const command: CommandResponse = await users.update({
    data: { id: 1, name: "A" },
  });
  const checked: CommandResponse = await users.updateOrThrow({
    data: { id: 1, name: "A" },
  });
  const optional: { name: string } | null = await users.update({
    data: { id: 1, name: "A" },
    returning: ["name"],
  });
  const required = await users.updateOrThrow({
    data: { id: 1, name: "A" },
    returning: ["name", { name: "posts", fields: () => ["title"] }],
  });
  const exact: { name: string; posts: { title: string }[] } = required;
  // @ts-expect-error only selected fields are returned
  required.id;
  // @ts-expect-error related unselected fields are unavailable
  required.posts[0].id;
  // @ts-expect-error unknown projection
  users.update({ data: { id: 1, name: "A" }, returning: ["unknown"] });
  // @ts-expect-error unknown nested projection
  users.updateOrThrow({
    data: { id: 1, name: "A" },
    returning: [{ name: "posts", fields: () => ["unknown"] }],
  });
  // @ts-expect-error checked update still requires id
  users.updateOrThrow({ data: { name: "A" } });
  const maybe: { returning?: readonly ["name"] } = {};
  // @ts-expect-error optional projection cannot silently infer a CommandResponse or non-null selected entity
  users.update({ data: { id: 1, name: "A" }, ...maybe });
  const args: UpdateReturningArgs<typeof entities, "User", readonly ["name"]> =
    { data: { id: 1, name: "A" }, returning: ["name"] };
  const row: { name: string } = await users.updateOrThrow(args);
  const typed = createQueryRunner(entities, {
    context: (_raw: unknown) => ({ tenant: 1 }),
  })("User");
  // @ts-expect-error standalone context required
  typed.updateOrThrow({ data: { id: 1, name: "A" }, returning: ["name"] });
  await typed.updateOrThrow({
    ctx: { tenant: 1 },
    data: { id: 1, name: "A" },
    returning: ["name"],
  });
  const app = createKataori({ entities });
  const implicit: { name: string } = await app.run({}, () =>
    app
      .runner("User")
      .updateOrThrow({ data: { id: 1, name: "A" }, returning: ["name"] }),
  );
  void [command, checked, optional, exact, row, implicit];
}
