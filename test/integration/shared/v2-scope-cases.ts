import assert from "node:assert/strict";
import type { DBClient } from "@kataori/db";
import { QExpr as qe } from "@kataori/db";
import { graphql } from "graphql";
import {
  createKataori,
  createQueryRunner,
  EntityBuilder,
  EntityNotFoundError,
  gql,
} from "../../../packages/entity/src/index.js";

function context(value: unknown) {
  if (
    !value ||
    typeof value !== "object" ||
    !("tenant" in value) ||
    typeof value.tenant !== "number"
  )
    throw new Error("tenant required");
  return { tenant: value.tenant };
}

/** Called within the relation suite's disposable database for both SQL dialects. */
export async function verifyV2Scopes(client: DBClient) {
  for (const sql of [
    "CREATE TABLE scope_users (id INT PRIMARY KEY, tenant INT, deleted_at TIMESTAMP NULL)",
    "CREATE TABLE scope_posts (id INT PRIMARY KEY, user_id INT, tenant INT, removed_at TIMESTAMP NULL)",
    "INSERT INTO scope_users VALUES (1,1,NULL),(2,1,NULL),(3,2,NULL),(4,1,'2026-01-01 00:00:00'),(5,1,NULL)",
    "INSERT INTO scope_posts VALUES (10,1,1,NULL),(11,1,1,NULL),(12,1,1,'2026-01-01 00:00:00'),(13,1,2,NULL),(14,4,1,NULL),(15,3,1,NULL),(16,5,1,'2026-01-01 00:00:00')",
  ])
    await client.rawCommand(sql);
  const Post = new EntityBuilder("Post", "scope_posts", "id")
    .scope("tenant", context, ({ ctx, field }) =>
      qe.eq(field("tenant"), qe.value(ctx.tenant)),
    )
    .softDelete("removed_at")
    .addColumn("id", gql.type("Int"), Number)
    .addEntityField("author", "User", {
      condition: (p, u) => qe.eq(qe.field(p, "user_id"), qe.field(u, "id")),
    })
    .build();
  const User = new EntityBuilder("User", "scope_users", "id")
    .scope("tenant", context, ({ ctx, field }) =>
      qe.eq(field("tenant"), qe.value(ctx.tenant)),
    )
    .softDelete()
    .addColumn("id", gql.type("Int"), Number)
    // Arbitrary SQL fields take the unsplit window-preserving path.
    .addField("marker", gql.type("Int"), [qe.raw("1")], ([v]) => Number(v))
    .addEntityField("posts", Post, {
      array: true,
      condition: (u, p) => qe.eq(qe.field(u, "id"), qe.field(p, "user_id")),
    })
    .addEntityField("copies", Post, {
      array: true,
      condition: (u, p) => qe.eq(qe.field(u, "id"), qe.field(p, "user_id")),
    })
    .addRelatedField(
      "count",
      gql.type("Int"),
      "posts",
      Post,
      ["id"],
      (posts) => posts.length,
    )
    .build();
  const entities = { User, Post };
  const ctx = { tenant: 1 };
  for (const relationStrategy of ["joined", "batch"] as const) {
    const runner = createQueryRunner(entities, {
      client,
      context,
      relationStrategy,
      batchSize: 1,
    });
    const target = runner("User").select([
      "id",
      "count",
      {
        name: "posts",
        tableAlias: "p",
        fields: () => ["id", { name: "author", fields: () => ["id"] }],
      },
      { name: "copies", fields: () => ["id"] },
    ]);
    const rows = await runner("User").fetch({
      target,
      ctx,
      alias: "u",
      where: ({ field }) =>
        qe.or(qe.eq(field("tenant"), qe.value(2)), qe.raw("1=1")),
      sort: [qe.sort(qe.field("u", "id"))],
    });
    assert.deepEqual(rows, [
      {
        id: 1,
        count: 2,
        posts: [
          { id: 10, author: { id: 1 } },
          { id: 11, author: { id: 1 } },
        ],
        copies: [{ id: 10 }, { id: 11 }],
      },
      { id: 2, count: 0, posts: [], copies: [] },
      { id: 5, count: 0, posts: [], copies: [] },
    ]);
    assert.deepEqual(
      await runner("User").fetchOne({ target, ctx, offset: 1 }),
      rows[1],
    );
    // Child qualification selects the parent; hydration returns all visible children.
    assert.deepEqual(
      await runner("User").fetchOne({
        target,
        ctx,
        where: qe.eq(qe.field("p", "id"), qe.value(10)),
      }),
      rows[0],
    );
    assert.equal(
      await runner("User").fetchOne({
        target,
        ctx,
        where: qe.eq(qe.field("p", "id"), qe.value(12)),
      }),
      null,
    );
    assert.deepEqual(
      await runner("User").fetchOne({
        target: ["marker", ...target],
        ctx,
      }),
      { marker: 1, ...rows[0] },
    );
    for (const id of [3, 4]) {
      assert.equal(
        await runner("User").fetchOne({
          target: ["id"],
          ctx,
          where: ({ field }) => qe.eq(field("id"), qe.value(id)),
        }),
        null,
      );
      await assert.rejects(
        runner("User").fetchOneOrThrow({
          target,
          ctx,
          where: ({ field }) => qe.eq(field("id"), qe.value(id)),
        }),
        EntityNotFoundError,
      );
    }
    const posts = await runner("Post").fetch({
      ctx,
      target: ["id", { name: "author", fields: () => ["id"] }],
      sort: [qe.sort(qe.field("t0", "id"))],
    });
    assert.deepEqual(posts, [
      { id: 10, author: { id: 1 } },
      { id: 11, author: { id: 1 } },
      { id: 14, author: null },
      { id: 15, author: null },
    ]);
    assert.deepEqual(
      await runner("User").fetch({
        ctx: { tenant: 2 },
        target: ["id"],
      }),
      [{ id: 3 }],
    );
    const withDeleted = await runner("User").fetch({
      ctx,
      target,
      scopes: { disable: ["softDelete"] },
      sort: [qe.sort(qe.field("t0", "id"))],
    });
    assert.deepEqual(
      withDeleted.map(({ id }) => id),
      [1, 2, 4, 5],
    );
    assert.deepEqual(withDeleted[0], {
      id: 1,
      count: 3,
      posts: [10, 11, 12].map((id) => ({ id, author: { id: 1 } })),
      copies: [10, 11, 12].map((id) => ({ id })),
    });
    assert.deepEqual(
      await runner("User").fetchOneOrThrow({
        ctx,
        target,
        scopes: { disable: ["softDelete"] },
        where: ({ field }) => qe.eq(field("id"), qe.value(4)),
      }),
      withDeleted[2],
    );
    assert.equal(
      await runner("User").fetchOne({
        ctx,
        target,
        scopes: { disable: ["softDelete"] },
        where: ({ field }) => qe.eq(field("id"), qe.value(3)),
      }),
      null,
    );
    assert.deepEqual(
      await runner("User").fetch({
        ctx,
        target,
        scopes: { disable: ["softDelete"] },
        offset: 2,
        limit: 1,
      }),
      [withDeleted[2]],
    );
    assert.deepEqual(
      await runner("User").fetchOne({
        ctx,
        target: ["marker", ...target],
        scopes: { disable: ["softDelete"] },
        where: qe.eq(qe.field("p", "id"), qe.value(12)),
      }),
      { marker: 1, ...withDeleted[0] },
    );
    const withoutTenant = await runner("User").fetch({
      ctx,
      target,
      scopes: { disable: ["tenant"] },
      sort: [qe.sort(qe.field("t0", "id"))],
    });
    assert.deepEqual(
      withoutTenant.map(({ id }) => id),
      [1, 2, 3, 5],
    );
    assert.deepEqual(
      withoutTenant[0].posts.map(({ id }) => id),
      [10, 11, 13],
    );
    for (const disable of [[], ["missing"]])
      assert.deepEqual(
        await runner("User").fetch({
          ctx,
          target,
          scopes: { disable },
          sort: [qe.sort(qe.field("t0", "id"))],
        }),
        rows,
      );
    const all = await runner("User").fetch({
      ctx,
      target,
      scopes: false,
      sort: [qe.sort(qe.field("t0", "id"))],
    });
    // Unpaged joined reads do not promise ordering within relation collections.
    for (const row of all) {
      row.posts.sort((a, b) => a.id - b.id);
      row.copies.sort((a, b) => a.id - b.id);
    }
    assert.deepEqual(
      await runner("User").fetch({
        ctx,
        target,
        scopes: { disable: ["tenant", "softDelete"] },
        limit: 1,
      }),
      [all[0]],
    );
    assert.deepEqual(
      all.map(({ id }) => id),
      [1, 2, 3, 4, 5],
    );
    assert.deepEqual(all[0], {
      id: 1,
      count: 4,
      posts: [10, 11, 12, 13].map((id) => ({ id, author: { id: 1 } })),
      copies: [10, 11, 12, 13].map((id) => ({ id })),
    });
    assert.deepEqual(all[3], {
      id: 4,
      count: 1,
      posts: [{ id: 14, author: { id: 4 } }],
      copies: [{ id: 14 }],
    });
    assert.deepEqual(
      await runner("User").fetch({
        ctx,
        target,
        scopes: false,
        limit: 2,
        offset: 2,
      }),
      all.slice(2, 4),
    );
    assert.deepEqual(
      await runner("User").fetchOneOrThrow({
        ctx,
        target,
        scopes: false,
        where: ({ field }) => qe.eq(field("id"), qe.value(4)),
      }),
      all[3],
    );
    // Raw fields use a different hydration path; explicit child WHERE still qualifies parents.
    assert.deepEqual(
      await runner("User").fetchOne({
        ctx,
        target: ["marker", ...target],
        scopes: false,
        where: qe.eq(qe.field("p", "id"), qe.value(12)),
      }),
      { marker: 1, ...all[0] },
    );
    assert.deepEqual(
      await runner("User").fetch({
        ctx,
        target,
        scopes: true,
        sort: [qe.sort(qe.field("t0", "id"))],
      }),
      rows,
    );
    assert.deepEqual(
      await runner("User").fetch({
        ctx,
        target,
        sort: [qe.sort(qe.field("t0", "id"))],
      }),
      rows,
    );
  }
  const runner = createQueryRunner(entities, { client, context });
  const tx = await client.transaction();
  try {
    await tx.rawCommand(
      "UPDATE scope_posts SET removed_at = CURRENT_TIMESTAMP WHERE id = 10 AND tenant = 1",
    );
    assert.deepEqual(
      await runner
        .withClient(tx)("User")
        .fetchOne({
          ctx,
          target: ["id", "count"],
          where: ({ field }) => qe.eq(field("id"), qe.value(1)),
        }),
      { id: 1, count: 1 },
    );
    assert.deepEqual(
      await runner
        .withClient(tx)("User")
        .fetchOne({
          ctx,
          target: ["id", "count"],
          scopes: false,
          where: ({ field }) => qe.eq(field("id"), qe.value(1)),
        }),
      { id: 1, count: 4 },
    );
    await tx.rawCommand(
      "UPDATE scope_posts SET removed_at = NULL WHERE id = 10 AND tenant = 1",
    );
    assert.deepEqual(
      await runner
        .withClient(tx)("User")
        .fetchOne({
          ctx,
          target: ["id", "count"],
          where: ({ field }) => qe.eq(field("id"), qe.value(1)),
        }),
      { id: 1, count: 2 },
    );
  } finally {
    await tx.rollback();
  }
  const { schema } = createKataori({ entities, client, context })
    .entityQuery("usersWithDeleted", {
      entity: "User",
      query: () => ({ scopes: { disable: ["softDelete"] } }),
    })
    .entityQueryOne("oneWithDeleted", {
      entity: "User",
      query: () => ({
        scopes: { disable: ["softDelete"] },
        where: ({ field }) => qe.eq(field("id"), qe.value(4)),
      }),
    })
    .entityQuery("users", { entity: "User" })
    .entityQuery("allUsers", {
      entity: "User",
      query: () => ({ scopes: false, sort: [qe.sort(qe.field("t0", "id"))] }),
    })
    .entityQueryOne("deletedUser", {
      entity: "User",
      query: () => ({
        scopes: false,
        where: ({ field }) => qe.eq(field("id"), qe.value(4)),
      }),
    })
    .entityQueryOne("user", {
      entity: "User",
      args: { id: gql.type("Int") },
      query: ({ args }) => ({
        where: ({ field }) => qe.eq(field("id"), qe.value(args.id)),
      }),
    })
    .build();
  const result = await graphql({
    schema,
    source:
      "{ users { id count posts { id } } user(id:4) { id } foreign:user(id:3) { id } }",
    contextValue: ctx,
  });
  assert.equal(result.errors, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(result.data)), {
    users: [
      { id: 1, count: 2, posts: [{ id: 10 }, { id: 11 }] },
      { id: 2, count: 0, posts: [] },
      { id: 5, count: 0, posts: [] },
    ],
    user: null,
    foreign: null,
  });
  const denied = await graphql({ schema, source: "{ users { id } }" });
  assert.match(denied.errors?.[0].message ?? "", /tenant required/);
  const selected = await graphql({
    schema,
    contextValue: ctx,
    source:
      "{ usersWithDeleted { id count } oneWithDeleted { id posts { id author { id } } } user(id:4) { id } }",
  });
  assert.equal(selected.errors, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(selected.data)), {
    usersWithDeleted: [
      { id: 1, count: 3 },
      { id: 2, count: 0 },
      { id: 4, count: 1 },
      { id: 5, count: 1 },
    ],
    oneWithDeleted: { id: 4, posts: [{ id: 14, author: { id: 4 } }] },
    user: null,
  });
  const unscoped = await graphql({
    schema,
    contextValue: ctx,
    source:
      "{ allUsers { id count } deletedUser { id posts { id author { id } } } user(id:4) { id } }",
  });
  assert.equal(unscoped.errors, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(unscoped.data)), {
    allUsers: [
      { id: 1, count: 4 },
      { id: 2, count: 0 },
      { id: 3, count: 1 },
      { id: 4, count: 1 },
      { id: 5, count: 1 },
    ],
    deletedUser: { id: 4, posts: [{ id: 14, author: { id: 4 } }] },
    user: null,
  });
}
