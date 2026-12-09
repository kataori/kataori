import { QExpr as qe } from "@kataori/db";
import {
  createKataori,
  createQueryRunner,
  EntityBuilder,
  EntityNotFoundError,
  gql,
} from "../../packages/entity/src/index.js";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
function exact<A, B>(..._check: Equal<A, B> extends true ? [] : [never]) {}

export async function appQueryTypes() {
  const Post = new EntityBuilder("Post", "posts", "id")
    .addColumn("title", gql.type("String"), String)
    .build();
  const User = new EntityBuilder("User", "users", "id")
    .addColumn("name", gql.type("String"), String)
    .addColumn("nick", gql.type("String", false, true), (v) =>
      v === null ? null : String(v),
    )
    .addEntityField("posts", Post, {
      array: true,
      condition: (u, p) => qe.eq(qe.field(u, "id"), qe.field(p, "user_id")),
    })
    .build();
  const client = {
    rawQuery: async () => [],
    rawCommand: async () => ({ insertId: 0, affectedRows: 0, changedRows: 0 }),
  };
  const runner = createQueryRunner(
    { User, Post },
    { client, context: (_raw: unknown) => ({ tenant: "a" }) },
  );
  const target = runner("User").select([
    "name",
    "nick",
    { name: "posts", fields: () => ["title"] },
  ]);
  const scoped = runner.withClient(async () => client);
  const one = await scoped("User").fetchOne({
    target,
    ctx: { tenant: "a" },
  });
  exact<
    typeof one,
    { name: string; nick: string | null; posts: { title: string }[] } | null
  >();
  const page = await scoped("User").fetchPage({
    target,
    ctx: { tenant: "a" },
    limit: 10,
  });
  exact<typeof page.items, NonNullable<typeof one>[]>();
  const cursorArgs = { target, ctx: { tenant: "a" }, limit: 10 };
  const cursorPage = await scoped("User").fetchCursorPage(cursorArgs);
  exact<typeof cursorPage.items, NonNullable<typeof one>[]>();
  exact<typeof cursorPage.nextCursor, string | null>();
  await scoped("User").fetchCursorPage({
    ...cursorArgs,
    after: cursorPage.nextCursor,
  });
  // @ts-expect-error cursors cannot be combined with offsets
  scoped("User").fetchCursorPage({ ...cursorArgs, offset: 1 });
  await scoped("User").fetchCursorPage({
    ...cursorArgs,
    orderBy: [{ column: "created_at", direction: "DESC" }],
  });
  // @ts-expect-error general SQL expressions are not cursor order columns
  scoped("User").fetchCursorPage({ ...cursorArgs, sort: [] });
  // @ts-expect-error scoped cursor pages require a context
  scoped("User").fetchCursorPage({ target, limit: 1 });
  // @ts-expect-error pages need an explicit size
  scoped("User").fetchPage({ target, ctx: { tenant: "a" } });
  const required = await scoped("User").fetchOneOrThrow({
    target,
    ctx: { tenant: "a" },
  });
  exact<
    typeof required,
    { name: string; nick: string | null; posts: { title: string }[] }
  >();
  // @ts-expect-error nullable single result needs a check
  one.name;
  // @ts-expect-error unselected field is absent
  required.id;
  // @ts-expect-error context remains required after client scoping
  scoped("User").fetchOne({ target });
  // @ts-expect-error limit is fixed for single queries
  scoped("User").fetchOne({ target, ctx: { tenant: "a" }, limit: 2 });
  // @ts-expect-error invalid entity is rejected
  scoped("Missing").fetchOneOrThrow({
    target: [],
    ctx: { tenant: "a" },
  });
  // @ts-expect-error nested selection belongs to Post
  runner("User").select([{ name: "posts", fields: () => ["name"] }]);
  new EntityBuilder("Bad", "bad", "id").addColumn(
    "name",
    gql.type("String"),
    // @ts-expect-error field parser must match String
    Number,
  );
  new EntityBuilder("Bad", "bad", "id").addColumn(
    "name",
    gql.type("String"),
    // @ts-expect-error nullable parser cannot be used for a required String
    (_v: unknown) => null,
  );
  const app = createKataori({ entities: { User, Post }, client });
  app.entityQueryOne("user", {
    entity: "User",
    args: { id: gql.type("Int") },
    query: ({ args }) => ({
      where: qe.eq(qe.field("t0", "id"), qe.value(args.id)),
    }),
  });
  // @ts-expect-error single query cannot set a limit
  app.entityQueryOne("bad", { entity: "User", query: () => ({ limit: 2 }) });
  // @ts-expect-error unknown entity
  app.entityQueryOne("bad", { entity: "Missing" });
  const code: "ENTITY_NOT_FOUND" = new EntityNotFoundError("User").code;
  void code;
}
