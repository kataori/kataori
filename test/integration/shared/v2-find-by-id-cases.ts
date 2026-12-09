import assert from "node:assert/strict";
import type { DBClient } from "@kataori/db";
import { QExpr as qe } from "@kataori/db";
import { column } from "@kataori/db/schema";
import {
  createKataori,
  createQueryRunner,
  EntityBuilder,
  EntityNotFoundError,
  gql,
} from "../../../packages/entity/src/index.js";

export async function verifyV2FindById(client: DBClient) {
  await client.rawCommand(
    "CREATE TABLE find_users (user_id BIGINT PRIMARY KEY, tenant INT, name TEXT, deleted_at TIMESTAMP NULL)",
  );
  await client.rawCommand(
    "CREATE TABLE find_posts (id INT PRIMARY KEY, user_id BIGINT, title TEXT, deleted_at TIMESTAMP NULL)",
  );
  await client.rawCommand(
    "INSERT INTO find_users VALUES (9007199254740993,1,'Alice',NULL),(2,2,'Other',NULL),(3,1,'Deleted','2026-01-01 00:00:00')",
  );
  await client.rawCommand(
    "INSERT INTO find_posts VALUES (1,9007199254740993,'First',NULL),(2,9007199254740993,'Second',NULL),(3,9007199254740993,'Deleted','2026-01-01 00:00:00')",
  );
  const context = (raw: unknown) => {
    if (
      !raw ||
      typeof raw !== "object" ||
      !("tenant" in raw) ||
      typeof raw.tenant !== "number"
    )
      throw new Error("tenant required");
    return { tenant: raw.tenant };
  };
  const Post = new EntityBuilder("Post", "find_posts", "id")
    .softDelete()
    .addColumn("title", gql.type("String"), String)
    .addEntityField("author", "User", {
      condition: (p, u) =>
        qe.eq(qe.field(p, "user_id"), qe.field(u, "user_id")),
    })
    .build();
  const User = new EntityBuilder("User", "find_users", "user_id")
    .primaryKey({
      user_id: (value: unknown) => {
        if (
          typeof value !== "bigint" &&
          !(typeof value === "string" && /^[+-]?\d+$/.test(value))
        )
          throw new Error("key required");
        return value;
      },
    })
    .addColumn("id", gql.type("ID"), String, "user_id")
    .addColumn("name", gql.type("String"), String)
    .addField(
      "joinedCount",
      gql.type("Int"),
      [qe.raw("COUNT(*) OVER ()")],
      ([count]) => Number(count),
    )
    .scope("tenant", context, ({ ctx, field }) =>
      qe.eq(field("tenant"), qe.value(ctx.tenant)),
    )
    .softDelete()
    .addEntityField("posts", Post, {
      array: true,
      condition: (u, p) =>
        qe.eq(qe.field(u, "user_id"), qe.field(p, "user_id")),
    })
    .addEntityField("otherPosts", Post, {
      array: true,
      condition: (u, p) =>
        qe.eq(qe.field(u, "user_id"), qe.field(p, "user_id")),
    })
    .defaultSelection([
      "id",
      "name",
      {
        name: "posts",
        fields: ["title", { name: "author", fields: ["name"] }],
      },
    ])
    .build();
  const app = createKataori({ entities: { User, Post }, client, context });
  const users = app.runner("User");
  const id = 9007199254740993n;
  await app.run({ tenant: 1 }, async () => {
    const result = await users.findByIdOrThrow(id);
    assert.equal(result.id, "9007199254740993");
    assert.equal(result.name, "Alice");
    assert.deepEqual(result.posts.map((p) => p.title).sort(), [
      "First",
      "Second",
    ]);
    assert.ok(result.posts.every((p) => p.author?.name === "Alice"));
    assert.deepEqual(await users.findById(id, { target: ["name"] }), {
      name: "Alice",
    });
    assert.deepEqual(
      await users.findByIds(["3", id, "999", "2", id], { target: ["name"] }),
      [null, { name: "Alice" }, null, null, { name: "Alice" }],
    );
    const [other, alice, again] = await users.findByIds(["2", id, "02"], {
      scopes: false,
    });
    assert.equal(other?.name, "Other");
    assert.equal(again?.name, "Other");
    assert.equal(alice?.posts.length, 3);
    const views = await users.findByIds([id], {
      target: [
        { name: "posts", fields: () => ["title"] },
        { name: "otherPosts", fields: () => ["title"] },
      ],
    });
    assert.deepEqual(views[0]?.posts, [
      { title: "First" },
      { title: "Second" },
    ]);
    assert.deepEqual(views[0]?.otherPosts, views[0]?.posts);
    const targets = users.select([
      "joinedCount",
      { name: "posts", fields: () => ["title"] },
    ]);
    const windowRows = await users.findByIds([id, "2", "02"], {
      scopes: false,
      target: targets,
    });
    assert.deepEqual(
      windowRows.map((row) => row?.joinedCount),
      [3, 1, 1],
    );
    assert.equal(await users.findById("2"), null);
    assert.equal(await users.findById("3"), null);
    assert.equal(
      (
        await users.findByIdOrThrow("3", {
          scopes: { disable: ["softDelete"] },
        })
      ).name,
      "Deleted",
    );
    assert.equal(
      (await users.findByIdOrThrow("2", { scopes: false })).name,
      "Other",
    );
    await assert.rejects(users.findById("2' OR 1=1 --"), /key required/);
    assert.equal(await users.findById("999"), null);
    await assert.rejects(users.findByIdOrThrow("999"), EntityNotFoundError);
    const rollback = new Error("rollback lookup");
    await assert.rejects(
      app.transaction(async () => {
        await app.db
          .command`UPDATE find_users SET name = ${"Changed"} WHERE user_id = ${id}`;
        assert.equal(
          (
            await users.findByIdOrThrow(id, {
              lock: "FOR UPDATE",
              target: ["name"],
            })
          ).name,
          "Changed",
        );
        assert.equal(
          (await users.withClient(client).findByIdOrThrow(id)).name,
          "Alice",
        );
        assert.deepEqual(
          await users.findByIds([id, "999"], {
            lock: "FOR UPDATE",
            target: ["name"],
          }),
          [{ name: "Changed" }, null],
        );
        throw rollback;
      }),
      (error) => error === rollback,
    );
    assert.equal((await users.findByIdOrThrow(id)).name, "Alice");
  });
  await app.run({ tenant: 2 }, async () => {
    assert.equal(await users.findById(id), null);
    assert.equal((await users.findByIdOrThrow("2")).name, "Other");
  });
  await assert.rejects(users.findById(id), /No execution context/);

  const collation =
    client.dialect === "mysql"
      ? " CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
      : "";
  await client.rawCommand(
    "CREATE TABLE find_text_keys (id CHAR(6)" +
      collation +
      " PRIMARY KEY, label VARCHAR(30))",
  );
  await client.rawCommand(
    "INSERT INTO find_text_keys VALUES ('ab','short'),('abcdef','full')",
  );
  const Text = new EntityBuilder("Text", "find_text_keys", "id")
    .addColumn("label", gql.type("String"), String)
    .build();
  const text = createQueryRunner({ Text }, { client })("Text");
  const spellings = ["abcdefg", "ab ", "abcdef", "ab", "ab ", "missing"];
  const found = await text.findByIds(spellings, { target: ["label"] });
  assert.deepEqual(
    found,
    await Promise.all(
      spellings.map((id) => text.findById(id, { target: ["label"] })),
    ),
  );
  assert.deepEqual(found, [
    null,
    { label: "short" },
    { label: "full" },
    { label: "short" },
    { label: "short" },
    null,
  ]);

  await client.rawCommand(
    "CREATE TABLE find_records (tenant INT, external_id BIGINT, amount DECIMAL(38,18), name TEXT, PRIMARY KEY(tenant,external_id,amount))",
  );
  const amount = "9007199254740993.123456789012345678";
  await client.command`INSERT INTO find_records VALUES (${1},${id},${amount},${"Exact"})`;
  const RecordEntity = new EntityBuilder("RecordEntity", "find_records", [
    "tenant",
    "external_id",
    "amount",
  ])
    .primaryKey({
      tenant: Number,
      external_id: (value: unknown) => String(value),
      amount: (value: unknown) => String(value),
    })
    .addColumn("name", gql.type("String"), String)
    .defaultSelection(["name"])
    .build();
  const records = createQueryRunner(
    { RecordEntity },
    { client },
  )("RecordEntity");
  assert.deepEqual(
    await records.findById({ tenant: 1, external_id: String(id), amount }),
    { name: "Exact" },
  );
  const key = { tenant: 1, external_id: String(id), amount };
  assert.deepEqual(
    await records.findByIds([
      { ...key, tenant: 2 },
      key,
      { ...key, amount: amount + "0" },
      { ...key, amount: amount + "1" },
    ]),
    [null, { name: "Exact" }, { name: "Exact" }, null],
  );
  assert.equal(
    await records.findById({ tenant: 2, external_id: String(id), amount }),
    null,
  );
  assert.equal(
    await records.findById({
      tenant: 1,
      external_id: String(id),
      amount: "9007199254740993.123456789012345679",
    }),
    null,
  );
  const adjacent = "9007199254740993.123456789012345679";
  await client.command`INSERT INTO find_records VALUES (${1},${id},${adjacent},${"Adjacent"})`;
  const previousId = id - 1n;
  await client.command`INSERT INTO find_records VALUES (${1},${previousId},${amount},${"Previous ID"})`;
  const Declared = new EntityBuilder("Declared", "find_records", [
    "tenant",
    "external_id",
    "amount",
  ])
    .primaryKey({
      tenant: column.integer(),
      external_id: {
        column: column.bigint(),
        parse: (input: string) => {
          if (!/^rec_[0-9]+$/.test(input))
            throw new TypeError("Invalid record ID");
          return BigInt(input.slice(4));
        },
      },
      amount: column.decimal(38, 18),
    })
    .addColumn("name", gql.type("String"), String)
    .defaultSelection(["name"])
    .write({
      update: (data: { name: string; external_id: string }) => ({
        name: data.name,
        external_id: BigInt(data.external_id.slice(4)),
      }),
    })
    .build();
  const statements: string[] = [];
  const declared = createQueryRunner(
    { Declared },
    {
      client: {
        dialect: client.dialect,
        rawQuery: (sql, options) => {
          statements.push(sql);
          return client.rawQuery(sql, options);
        },
        rawCommand: client.rawCommand.bind(client),
      },
    },
  )("Declared");
  const exact = { tenant: 1, external_id: "rec_" + id, amount };
  const keys = [
    { ...exact, amount: adjacent },
    exact,
    { ...exact, tenant: 99 },
    { ...exact, external_id: "rec_" + previousId },
    exact,
  ];
  const batch = await declared.findByIds(keys);
  assert.deepEqual(batch, [
    { name: "Adjacent" },
    { name: "Exact" },
    null,
    { name: "Previous ID" },
    { name: "Exact" },
  ]);
  assert.equal(statements.length, 1);
  assert.match(statements[0], /VALUES /);
  assert.doesNotMatch(statements[0], /UNION ALL/);
  if (client.dialect === "mysql")
    assert.match(statements[0], /AS DECIMAL\(38,18\)/);
  assert.deepEqual(
    batch,
    await Promise.all(keys.map((key) => declared.findById(key))),
  );
  const issued = statements.length;
  await assert.rejects(
    declared.findByIds([exact, { ...exact, amount: amount + "1" }]),
    /decimal/i,
  );
  await assert.rejects(
    declared.findById({ ...exact, external_id: "bad" }),
    /Invalid record ID/,
  );
  await assert.rejects(
    declared.findById({ ...exact, external_id: "rec_9223372036854775808" }),
    /bigint/i,
  );
  assert.equal(statements.length, issued);
  await declared.update({ data: { ...exact, name: "Renamed" } });
  assert.deepEqual(await declared.findById(exact), { name: "Renamed" });
  assert.deepEqual(await declared.findById(keys[0]), { name: "Adjacent" });
}
