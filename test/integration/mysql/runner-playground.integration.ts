import assert from "node:assert/strict";
import { test } from "node:test";
import { QExpr as qe } from "@kataori/db";
import { MysqlClient } from "@kataori/db/mysql";
import { withPlayground } from "../../../examples/playground/database.js";

test("runner playground fetches real relations and removes its database on success and failure", async () => {
  let database = "";
  let admin: MysqlClient | undefined;
  const users = await withPlayground(async (runner, client) => {
    database = client.connectionOption.database!;
    admin = new MysqlClient({
      ...client.connectionOption,
      database: undefined,
    });
    return runner("User").fetch({
      ctx: { tenantId: 1 },
      target: [
        "name",
        "greeting",
        "postCount",
        { name: "posts", fields: () => ["id", "title"] },
      ],
      alias: "u",
      sort: [qe.sort(qe.field("u", "id"), "ASC")],
    });
  });
  assert.ok(admin);
  assert.ok(users);
  // Relation order is unspecified unless an explicit child sort is requested.
  for (const user of users)
    user.posts.sort((a, b) => Number(a.id) - Number(b.id));
  assert.deepEqual(users, [
    {
      name: "Alice",
      greeting: "Hello, Alice!",
      postCount: 2,
      posts: [
        { id: 10, title: "First post" },
        { id: 11, title: "Second post" },
      ],
    },
    {
      name: "Bob",
      greeting: "Hello, Bob!",
      postCount: 1,
      posts: [{ id: 12, title: "Hello" }],
    },
    { name: "Carol", greeting: "Hello, Carol!", postCount: 0, posts: [] },
  ]);
  assert.deepEqual(
    await admin.query`SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${database}`,
    [],
  );
  const failure = new Error("user script failed");
  await assert.rejects(
    withPlayground(async (_runner, client) => {
      database = client.connectionOption.database!;
      throw failure;
    }),
    (error: unknown) => error === failure,
  );
  assert.deepEqual(
    await admin.query`SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ${database}`,
    [],
  );
});

test("entity fields support a single author, nested posts, and missing authors", async () => {
  await withPlayground(async (runner) => {
    const posts = await runner("Post").fetch({
      ctx: { tenantId: 1 },
      target: [
        "title",
        {
          name: "author",
          fields: () => [
            "name",
            "greeting",
            { name: "posts", fields: () => ["title"] },
          ],
        },
      ],
      alias: "p",
      sort: [qe.sort(qe.field("p", "id"), "ASC")],
    });
    // These nested members are inferred from the selection, including null.
    for (const post of posts)
      post.author?.posts.sort((a, b) => a.title.localeCompare(b.title));
    const alice = {
      name: "Alice",
      greeting: "Hello, Alice!",
      posts: [{ title: "First post" }, { title: "Second post" }],
    };
    assert.deepEqual(posts, [
      { title: "First post", author: alice },
      { title: "Second post", author: alice },
      {
        title: "Hello",
        author: {
          name: "Bob",
          greeting: "Hello, Bob!",
          posts: [{ title: "Hello" }],
        },
      },
      { title: "Draft", author: null },
    ]);
  });
});
