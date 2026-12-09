import {
  createKataori,
  EntityNotFoundError,
  gql,
  type OperationGuard,
} from "@kataori/entity";
import { graphql } from "graphql";
import { type PlaygroundContext, parseContext } from "./context.js";
import { entities } from "./entities.js";
import { qe, show, withPlayground } from "./playground.js";

// Save to type-check and run. See entities.ts for entity definitions and seed.ts for sample data.
// Run yarn playground:sql to see the SQL.
await withPlayground(async (runner, client) => {
  const ctx = { tenantId: 1 };
  const users = runner("User");
  await show("主キーだけ指定して既定の関連も取得", () =>
    users.findById(1, { ctx }),
  );
  await show("主キー取得のtargetを上書き", () =>
    users.findByIdOrThrow(1, { ctx, target: ["name"] }),
  );
  // Reuse the selection with select() to infer related fields without an `as const` assertion.
  const author = users.select(["id", "name"]);
  await show(
    "一覧のページと総件数（テナント・論理削除条件を共通適用）",
    async () => {
      const filter = { ctx };
      const [items, totalCount] = await Promise.all([
        users.fetch({
          ...filter,
          target: author,
          limit: 2,
          sort: [qe.sort(qe.field("t0", "id"), "ASC")],
        }),
        users.count(filter),
      ]);
      return { items, totalCount };
    },
  );
  await show("論理削除scopeだけ無効にした件数", () =>
    users.count({ ctx, scopes: { disable: ["softDelete"] } }),
  );
  await show("削除済みユーザーのexistsはfalse", () =>
    users.exists({
      ctx,
      where: ({ field }) => qe.eq(field("id"), qe.value(5)),
    }),
  );
  const details = users.select([
    "id",
    "name",
    "greeting",
    "postCount",
    {
      name: "posts",
      fields: () => ["id", "title", { name: "author", fields: () => author }],
    },
  ]);
  await show("User一覧 → posts → author", () =>
    users.fetch({
      ctx,
      target: details,
      alias: "u",
      sort: [qe.sort(qe.field("u", "id"), "ASC")],
    }),
  );
  await show("単件取得（投稿は全件取得）", () =>
    users.fetchOneOrThrow({
      ctx,
      target: details,
      where: ({ field }) => qe.eq(field("id"), qe.value(1)),
    }),
  );
  await show("Post → author（著者なしはnull）", () =>
    runner("Post").fetch({
      ctx,
      target: ["title", { name: "author", fields: () => author }],
      sort: [qe.sort(qe.field("t0", "id"), "ASC")],
    }),
  );
  const missing = {
    ctx,
    target: author,
    where: qe.eq(qe.field("t0", "id"), qe.value(-1)),
  };
  await show("未検出はnull", () => users.fetchOne(missing));
  try {
    await users.fetchOneOrThrow(missing);
  } catch (error) {
    if (!(error instanceof EntityNotFoundError)) throw error;
    console.log("必須取得の未検出:", error.code, error.entity);
  }

  // Use the same runner with a transaction. The caller handles commit or rollback.
  const tx = await client.transaction();
  try {
    await tx.command`UPDATE users SET name = ${"Alice (transaction)"} WHERE id = ${1} AND tenant_id = ${ctx.tenantId}`;
    await show("transaction内の変更", () =>
      runner
        .withClient(tx)("User")
        .fetchOneOrThrow({
          ctx,
          target: author,
          where: ({ field }) => qe.eq(field("id"), qe.value(1)),
        }),
    );
    await tx.command`UPDATE posts SET deleted_at = CURRENT_TIMESTAMP WHERE id = ${10} AND tenant_id = ${ctx.tenantId}`;
    await show("論理削除後 → postsとpostCountに自動反映", () =>
      runner
        .withClient(tx)("User")
        .fetchOneOrThrow({
          ctx,
          target: details,
          where: ({ field }) => qe.eq(field("id"), qe.value(1)),
        }),
    );
    await tx.command`UPDATE posts SET deleted_at = NULL WHERE id = ${10} AND tenant_id = ${ctx.tenantId}`;
    await show("復元後", () =>
      runner
        .withClient(tx)("User")
        .fetchOneOrThrow({
          ctx,
          target: details,
          where: ({ field }) => qe.eq(field("id"), qe.value(1)),
        }),
    );
  } finally {
    await tx.rollback();
  }
  await show("rollback後の元runner", () =>
    users.fetchOneOrThrow({
      ctx,
      target: author,
      where: ({ field }) => qe.eq(field("id"), qe.value(1)),
    }),
  );

  await show("contextでテナント切替", () =>
    users.fetch({
      ctx: { tenantId: 2 },
      target: author,
    }),
  );
  await show("削除済みEntityの取得はnull", () =>
    users.fetchOne({
      ctx,
      target: author,
      where: ({ field }) => qe.eq(field("id"), qe.value(5)),
    }),
  );

  await show(
    "全scopeを今回だけ無効化（別テナント・削除済み・関連も含む）",
    () => users.fetch({ ctx, target: details, scopes: false }),
  );
  await show("全scopeを無効化して削除済みEntityを単件取得", () =>
    users.fetchOneOrThrow({
      ctx,
      target: author,
      scopes: false,
      where: ({ field }) => qe.eq(field("id"), qe.value(5)),
    }),
  );
  await show("次のfetchは通常のscopeに戻る", () =>
    users.fetch({ ctx, target: author }),
  );

  await show("論理削除scopeだけ無効化（テナント条件は維持）", () =>
    users.fetch({
      ctx,
      target: details,
      scopes: { disable: ["softDelete"] },
    }),
  );
  await show("同じテナントの削除済みEntityを取得", () =>
    users.fetchOneOrThrow({
      ctx,
      target: author,
      scopes: { disable: ["softDelete"] },
      where: ({ field }) => qe.eq(field("id"), qe.value(5)),
    }),
  );
  const app = createKataori({ entities, client, context: parseContext });
  // The query and mutation share a guard that allows only tenant 1 in this demo.
  const permitted: OperationGuard<PlaygroundContext> = ({ ctx }) =>
    ctx.tenantId === 1;
  const canEditUser: OperationGuard<PlaygroundContext, { id: number }> = ({
    ctx,
    params,
  }) =>
    users.exists({
      ctx,
      where: ({ field }) => qe.eq(field("id"), qe.value(params.id)),
    });
  app
    .entityQueryOne("user", {
      entity: "User",
      args: { id: gql.type("ID") },
      decode: ({ id }) => ({ id: Number(id) }),
      check: ({ params }) => Number.isSafeInteger(params.id),
      guards: [permitted],
      query: ({ params }) => ({
        where: ({ field }) => qe.eq(field("id"), qe.value(params.id)),
      }),
    })
    .mutation("renameUser", {
      type: gql.type("Boolean"),
      args: { id: gql.type("ID"), name: gql.type("String") },
      decode: ({ id, name }) => ({ id: Number(id), name: name.trim() }),
      check: [
        ({ params }) => Number.isSafeInteger(params.id) && params.id > 0,
        ({ params }) => params.name.length > 0 && params.name.length <= 100,
      ],
      guards: [permitted, canEditUser],
      resolve: ({ params }) =>
        app.transaction(async () => {
          await app.runner("User").updateOrThrow({
            data: { id: params.id, name: params.name },
          });
          return true;
        }),
    });
  // Service functions can share the current context and transaction without passing them as arguments.
  const currentUser = () => app.runner("User").findByIdOrThrow(1);
  await app.run(ctx, async () => {
    await show("ALS: ctx省略で取得", currentUser);
    const rollback = new Error("デモ用rollback");
    try {
      await app.transaction(async () => {
        await show(
          "Entity create: テナント・作成日時・更新日時を自動設定",
          () =>
            app.runner("User").create({
              data: { id: 100, name: "Created in transaction" },
              relations: {
                posts: [
                  { create: { data: { id: 100, title: "Nested post" } } },
                ],
              },
            }),
        );
        await show(
          "Entity設定で自動保存された列",
          () =>
            app.db
              .query`SELECT tenant_id, created_at, updated_at FROM users WHERE id = ${100}`,
        );
        const updatedPost = await app.runner("Post").updateOrThrow({
          data: { id: 100, title: "Nested post updated" },
          returning: [
            "id",
            "title",
            { name: "author", fields: () => ["name"] },
          ],
          relations: {
            author: { update: { data: { name: "Nested author updated" } } },
          },
        });
        console.log(
          "updateOrThrow + returning: 更新済み投稿と著者",
          updatedPost,
        );
        await app.runner("Post").create({
          data: { id: 101, title: "Connect existing author" },
          relations: {
            author: {
              connect: {
                where: ({ field }) => qe.eq(field("id"), qe.value(100)),
              },
            },
          },
        });
        await show("ネスト作成・更新・connectの結果", () =>
          app.runner("User").fetchOneOrThrow({
            target: [
              "id",
              "name",
              { name: "posts", fields: () => ["id", "title"] },
            ],
            where: ({ field }) => qe.eq(field("id"), qe.value(100)),
          }),
        );
        await app.runner("User").updateWhere({
          data: { name: "ALS temporary" },
          where: ({ field }) => qe.eq(field("id"), qe.value(1)),
        });
        await show("ALS: 同じtransaction内の変更", currentUser);
        await show("明示client上書き: transaction外の元の値", () =>
          app.runner
            .withClient(client)("User")
            .fetchOneOrThrow({
              target: author,
              where: ({ field }) => qe.eq(field("id"), qe.value(1)),
            }),
        );
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    }
    await show("ALS: rollback後", currentUser);
  });
  const { schema } = app.build();
  await show("同じEntityをGraphQL単件Queryで取得", () =>
    graphql({
      schema,
      contextValue: ctx,
      source:
        "{ user(id:1) { id name posts { title } } missing:user(id:-1){id} }",
    }),
  );
  await show("Mutation: decodeでtrim → check → guards → 更新", () =>
    graphql({
      schema,
      contextValue: ctx,
      source: 'mutation { renameUser(id:"1", name:"  Alice renamed  ") }',
    }),
  );
  await show("空の名前はcheckで拒否", () =>
    graphql({
      schema,
      contextValue: ctx,
      source: 'mutation { renameUser(id:"1", name:"  ") }',
    }),
  );
  await show("tenant 2はguardsで拒否", () =>
    graphql({
      schema,
      contextValue: { tenantId: 2 },
      source: 'mutation { renameUser(id:"1", name:"Denied") }',
    }),
  );
  await show("対象ユーザーが存在しなければ2つ目のguardで拒否", () =>
    graphql({
      schema,
      contextValue: ctx,
      source: 'mutation { renameUser(id:"999", name:"Denied") }',
    }),
  );
  await show("拒否されたMutationでは値が変わらない", () =>
    users.fetchOneOrThrow({
      ctx,
      target: author,
      where: ({ field }) => qe.eq(field("id"), qe.value(1)),
    }),
  );
});
