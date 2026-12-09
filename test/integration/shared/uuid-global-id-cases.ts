import assert from "node:assert/strict";
import type { DBClient } from "@kataori/db";
import { QExpr as qe } from "@kataori/db";
import { column, encodeUuid, table, uuid } from "@kataori/db/schema";
import {
  createKataori,
  createQueryRunner,
  EntityBuilder,
  entityFromTable,
  gql,
} from "@kataori/entity";
import {
  createTestFactory,
  withTestTransaction,
} from "@kataori/entity/testing";
import { generateMigration } from "@kataori/migration";
import { graphql } from "graphql";

export async function verifyUuidGlobalIds(client: DBClient) {
  const users = table(
    "uuid_users",
    { id: column.uuidv7(), name: column.varchar(80) },
    { primaryKey: ["id"] },
  );
  const posts = table(
    "uuid_posts",
    { id: column.uuidv4(), user_id: column.uuid(), title: column.varchar(80) },
    {
      primaryKey: ["id"],
      foreignKeys: {
        uuid_posts_owner: {
          columns: ["user_id"],
          references: { table: users.name, columns: ["id"] },
        },
      },
    },
  );
  const memberships = table(
    "uuid_memberships",
    {
      tenant: column.integer(),
      owner: column.uuid(),
      label: column.varchar(40),
    },
    { primaryKey: ["tenant", "owner"] },
  );
  const plan = generateMigration({
    dialect: client.dialect,
    tables: [users, posts, memberships],
  });
  for (const statement of plan.statements) await client.rawCommand(statement);
  await withTestTransaction(client, async (tx) => {
    const owner = await createTestFactory(users).insertRow(tx, {
      name: "10%_off!",
    });
    const post = await createTestFactory(posts).insertRow(tx, {
      user_id: owner.id,
    });
    const [stored] = await tx.rawQuery("SELECT id, user_id FROM uuid_posts");
    assert.equal(posts.columns.id.parse(stored.id), post.id);
    assert.equal(users.columns.id.parse(stored.user_id), owner.id);
    const field = (name: string) => qe.field("u", name);
    const key = [field("id"), field("name")] as const;
    const id = encodeUuid(owner.id, client.dialect);
    for (const [where, count] of [
      [qe.tupleIn(key, [[id, "10%_off!"]]), 1],
      [qe.tupleCompare(key, ">", [id, "z"]), 0],
      [qe.contains(field("name"), "%_"), 1],
      [qe.endsWith(field("name"), "_!"), 0],
      [qe.not(qe.like(field("name"), "1%off!!")), 0],
      [
        qe.not(
          qe.exists({
            from: qe.table("uuid_posts", [], "p"),
            select: [qe.field("p", "id")],
            where: qe.eq(qe.field("p", "user_id"), field("id")),
          }),
        ),
        0,
      ],
      [qe.simpleWhere("u", { id: ["<>", null] }), 1],
      [qe.or(), 0],
    ] as const) {
      const query = {
        from: qe.table("uuid_users", [], "u"),
        select: [field("id")],
        where,
      };
      assert.equal((await tx.rawQuery(client.sql.query(query))).length, count);
      assert.equal(
        (await tx.executeQuery(client.sql.compileQuery(query))).length,
        count,
      );
    }
  });
  const Member = entityFromTable("Member", memberships, ["label"]).build();
  const memberApp = createKataori({ entities: { Member }, client });
  await memberApp.run({}, async () => {
    const members = memberApp.runner("Member");
    const owner = uuid.v4(),
      missing = uuid.v4();
    for (const tenant of [1, 2])
      await createTestFactory(memberships).insert(client, {
        tenant,
        owner,
        label: "tenant-" + tenant,
      });
    const keys = [
      { tenant: 2, owner },
      { tenant: 1, owner: missing },
      { tenant: 1, owner },
      { tenant: 2, owner },
    ];
    const rows = await members.findByIds(keys, { target: ["label"] });
    assert.deepEqual(rows, [
      { label: "tenant-2" },
      null,
      { label: "tenant-1" },
      { label: "tenant-2" },
    ]);
  });
  const UserID = gql.globalId("UuidUser", "user");
  const User = entityFromTable("UuidUser", users, ["id", "name"])
    .globalId("id", UserID)
    .check(
      async (_values, { operation, getValues }) =>
        operation === "create" ||
        typeof (await getValues("id")).id === "string",
    )
    .write({
      create: (data: { id?: string; name: string }) => data,
      update: (data: { name: string }) => data,
    })
    .addEntityField("posts", "UuidPost", {
      array: true,
      condition: (a, b) => qe.eq(qe.field(a, "id"), qe.field(b, "user_id")),
      write: { owner: "child", columns: { id: "user_id" } },
    })
    .defaultSelection(["id", "name"])
    .build();
  const Post = entityFromTable("UuidPost", posts, ["id", "user_id", "title"])
    .globalId("id", gql.globalId("UuidPost", "post"))
    .write({ create: (data: { id?: string; title: string }) => data })
    .defaultSelection(["id", "user_id", "title"])
    .build();
  const app = createKataori({
    types: [UserID],
    entities: { UuidUser: User, UuidPost: Post },
    client,
  });
  const sameId = uuid.v4();
  await app.run({}, async () => {
    await app.runner("UuidUser").create({
      data: { name: "Generated" },
      relations: {
        posts: [{ create: { data: { title: "Generated child" } } }],
      },
    });
    const [user] = await app
      .runner("UuidUser")
      .fetch({ target: ["id", "name"] });
    assert.equal(user.id[14], "7");
    const [post] = await app
      .runner("UuidPost")
      .fetch({ target: ["id", "user_id", "title"] });
    assert.equal(post.id[14], "4");
    assert.equal(post.user_id, user.id);
    assert.equal(
      await app.runner("UuidPost").exists({
        where: ({ field }) =>
          qe.and(
            qe.not(
              qe.tupleIn(
                [field("user_id"), field("title")],
                [[user.id, "Other"]],
              ),
            ),
            qe.tupleCompare([field("user_id"), field("id")], "=", [
              user.id,
              post.id,
            ]),
          ),
      }),
      true,
    );
    assert.equal(
      await app.runner("UuidPost").exists({
        where: ({ field }) =>
          qe.not(
            qe.tupleIn(
              [field("user_id"), field("title")],
              [[user.id, post.title]],
            ),
          ),
      }),
      false,
    );
    await app
      .runner("UuidUser")
      .update({ data: { id: user.id, name: "Updated" } });
    assert.equal(
      (await app.runner("UuidUser").findById(user.id))?.name,
      "Updated",
    );
    assert.equal(
      (
        await app.runner("UuidPost").fetch({
          target: ["user_id"],
          where: ({ field }) => qe.in(field("user_id"), [user.id]),
        })
      )[0]?.user_id,
      user.id,
    );
    assert.deepEqual(
      await app
        .runner("UuidUser")
        .findByIds([user.id, user.id], { target: ["name"] }),
      [{ name: "Updated" }, { name: "Updated" }],
    );
    const requests = [sameId, user.id, user.id];
    const lookup = app.runner("UuidUser");
    const selection = lookup.select([
      "id",
      { name: "posts", fields: () => ["title"] },
    ]);
    const batch = await lookup.findByIds(requests, {
      target: selection,
      alias: "request",
    });
    assert.deepEqual(
      batch,
      await Promise.all(
        requests.map((id) => lookup.findById(id, { target: selection })),
      ),
    );
    const Manual = new EntityBuilder("Manual", users.name, "id")
      .primaryKey({ id: users.columns.id })
      .addColumn("id", gql.type("ID"), String)
      .addColumn("name", gql.type("String"), String)
      .defaultSelection(["id", "name"])
      .build();
    const manual = createQueryRunner({ Manual }, { client })("Manual");
    const manualBatch = await manual.findByIds(requests);
    assert.deepEqual(
      manualBatch,
      await Promise.all(requests.map((id) => manual.findById(id))),
    );
    assert.deepEqual(manualBatch, [
      null,
      { id: user.id, name: "Updated" },
      { id: user.id, name: "Updated" },
    ]);
    assert.equal(batch[0], null);
    assert.deepEqual(batch[1]?.posts, [{ title: "Generated child" }]);
    const [stored] = await client.rawQuery(
      client.dialect === "mysql"
        ? "SELECT OCTET_LENGTH(id) AS bytes, BIN_TO_UUID(id, 0) AS id, BIN_TO_UUID(user_id, 0) AS owner FROM uuid_posts"
        : "SELECT pg_column_size(id) AS bytes, id, user_id AS owner FROM uuid_posts",
    );
    assert.equal(Number(stored.bytes), 16);
    assert.equal(stored.id, post.id);
    assert.equal(stored.owner, user.id);
    // Deliberately reuse the UUID across tables: GraphQL IDs must still be distinct.
    await app.runner("UuidUser").create({
      data: { id: sameId, name: "Shared UUID" },
      relations: {
        posts: [
          { create: { data: { id: sameId, title: "Shared UUID child" } } },
        ],
      },
    });
    const page = await app
      .runner("UuidUser")
      .fetchCursorPage({ limit: 1, target: ["id"] });
    assert.ok(page.nextCursor);
    const next = await app
      .runner("UuidUser")
      .fetchCursorPage({ limit: 1, target: ["id"], after: page.nextCursor });
    assert.deepEqual(
      new Set([...page.items, ...next.items].map((row) => row.id)),
      new Set([user.id, sameId]),
    );
    await assert.rejects(
      app
        .runner("UuidUser")
        .create({ data: { id: sameId, name: "Duplicate PK" } }),
    );
  });
  app.query("user", {
    type: gql.type("UuidUser", false, true),
    args: { id: gql.type(UserID) },
    resolve: ({ params, runner }) =>
      runner("UuidUser").findById(params.id, {
        target: [
          "id",
          "name",
          { name: "posts", fields: () => ["id", "title"] },
        ],
      }),
  });
  const { schema } = app.build();
  const result = await graphql({
    schema,
    source: "query($id:UuidUserID!) { user(id:$id) { id posts { id title } } }",
    variableValues: { id: `user:${sameId}` },
    contextValue: {},
  });
  assert.equal(result.errors, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(result.data)), {
    user: {
      id: `user:${sameId}`,
      posts: [{ id: `post:${sameId}`, title: "Shared UUID child" }],
    },
  });
  const wrong = await graphql({
    schema,
    source: "query($id:UuidUserID!) { user(id:$id) { id } }",
    variableValues: { id: `post:${sameId}` },
    contextValue: {},
  });
  assert.match(wrong.errors?.[0].message ?? "", /Expected user/);
}
