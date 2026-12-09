import assert from "node:assert/strict";
import type { DBClient } from "@kataori/db";
import { QExpr as qe } from "@kataori/db";
import {
  createKataori,
  EntityBuilder,
  gql,
} from "../../../packages/entity/src/index.js";

export async function verifyV2WriteSettings(client: DBClient) {
  await client.rawCommand(
    "CREATE TABLE settings_users (id INT PRIMARY KEY, name TEXT, tenant DECIMAL(38,18), created_at TIMESTAMP NULL, updated_at TIMESTAMP NULL)",
  );
  await client.rawCommand(
    "CREATE TABLE settings_posts (id INT PRIMARY KEY, user_id INT, title TEXT, tenant DECIMAL(38,18), created_at TIMESTAMP NULL, updated_at TIMESTAMP NULL)",
  );
  const parse = (raw: unknown) => {
    if (
      !raw ||
      typeof raw !== "object" ||
      !("tenant" in raw) ||
      typeof raw.tenant !== "string"
    )
      throw new Error("tenant required");
    return { tenant: raw.tenant };
  };
  let clock = new Date("2026-01-01T00:00:00Z");
  const now = () => clock;
  const Post = new EntityBuilder("Post", "settings_posts", "id")
    .contextColumn("tenant", "tenant", parse, (ctx) => ctx.tenant)
    .timestamps({ now })
    .write({
      create: (data: { id: number; title: string }) => data,
      update: (data: { title: string }) => data,
    })
    .addColumn("id", gql.type("Int"), Number)
    .addColumn("title", gql.type("String"), String)
    .build();
  const User = new EntityBuilder("User", "settings_users", "id")
    .contextColumn("tenant", "tenant", parse, (ctx) => ctx.tenant)
    .timestamps({ now })
    .write({
      create: (data: { id: number; name: string }) => data,
      update: (data: { name?: string }) => data,
    })
    .addColumn("id", gql.type("Int"), Number)
    .addColumn("name", gql.type("String"), String)
    .addEntityField("posts", Post, {
      array: true,
      condition: (u, p) => qe.eq(qe.field(u, "id"), qe.field(p, "user_id")),
      write: { owner: "child", columns: { id: "user_id" } },
    })
    .defaultSelection(["name", { name: "posts", fields: ["title"] }])
    .build();
  const app = createKataori({
    entities: { User, Post },
    context: parse,
    client,
  });
  const tenant = "9007199254740993.123456789012345678";
  const other = "9007199254740993.123456789012345679";
  const id =
    (n: number) =>
    ({ field }: { field: (name: string) => ReturnType<typeof qe.field> }) =>
      qe.eq(field("id"), qe.value(n));
  const row = async (table: string, n: number) =>
    (
      await client.rawQuery(
        `SELECT tenant, created_at, updated_at FROM ${table} WHERE id = ${n}`,
        { rowsAsArray: true },
      )
    )[0];
  await app.run({ tenant }, async () => {
    await app.runner("User").create({
      data: { id: 1, name: "Alice" },
      relations: {
        posts: [{ create: { data: { id: 10, title: "First" } } }],
      },
    });
    assert.deepEqual(await app.runner("User").findById(1), {
      name: "Alice",
      posts: [{ title: "First" }],
    });
    const initial = await row("settings_users", 1);
    assert.equal(initial[0], tenant);
    assert.deepEqual(await row("settings_posts", 10), initial);
    assert.ok(initial[1]);
    assert.deepEqual(initial[1], initial[2]);
    clock = new Date("2026-02-01T00:00:00Z");
    await app.runner("User").updateWhere({
      data: {},
      where: id(1),
      relations: {
        posts: [{ update: { data: { title: "Edited" }, where: id(10) } }],
      },
    });
    const edited = await row("settings_users", 1);
    assert.deepEqual(edited[1], initial[1]);
    assert.notDeepEqual(edited[2], initial[2]);
    assert.deepEqual(await row("settings_posts", 10), edited);
    await app.runner("Post").create({ data: { id: 11, title: "Orphan" } });
    clock = new Date("2026-03-01T00:00:00Z");
    await app.runner("User").updateWhere({
      data: {},
      where: id(1),
      relations: { posts: [{ connect: { where: id(11) } }] },
    });
    assert.deepEqual(
      (await row("settings_posts", 11))[2],
      (await row("settings_users", 1))[2],
    );
    assert.deepEqual((await row("settings_posts", 11))[1], edited[2]);
    const beforeRollback = await row("settings_users", 1);
    clock = new Date("2026-04-01T00:00:00Z");
    await assert.rejects(
      app.transaction(async () => {
        await app
          .runner("User")
          .updateWhere({ data: { name: "Rollback" }, where: id(1) });
        throw new Error("rollback");
      }),
      /rollback/,
    );
    assert.deepEqual(await row("settings_users", 1), beforeRollback);
    assert.equal((await app.runner("User").findByIdOrThrow(1)).name, "Alice");
  });
  await app.run({ tenant: other }, async () => {
    assert.equal(await app.runner("User").findById(1), null);
    assert.equal(
      (
        await app
          .runner("User")
          .updateWhere({ data: { name: "Blocked" }, where: id(1) })
      ).affectedRows,
      0,
    );
    await app.runner("User").updateWhere({
      data: { name: "Admin" },
      where: id(1),
      scopes: { disable: ["tenant"] },
    });
    assert.equal((await row("settings_users", 1))[0], tenant); // Disabling scope must not transfer ownership.
  });

  // A child-owned relation may itself assign the context column. Existing rows cannot be moved.
  await client.rawCommand(
    "CREATE TABLE settings_tenants (id DECIMAL(38,18) PRIMARY KEY, label TEXT)",
  );
  const Tenant = new EntityBuilder("Tenant", "settings_tenants", "id")
    .write({
      create: (data: { id: string; label: string }) => data,
      update: (_: Record<string, never>) => ({}),
    })
    .addColumn("id", gql.type("String"), String)
    .addEntityField("users", User, {
      array: true,
      condition: (t, u) => qe.eq(qe.field(t, "id"), qe.field(u, "tenant")),
      write: { owner: "child", columns: { id: "tenant" } },
    })
    .build();
  const admin = createKataori({
    entities: { User, Post, Tenant },
    context: parse,
    client,
  });
  await admin.run({ tenant: other }, async () => {
    await assert.rejects(
      admin.runner("Tenant").create({
        data: { id: other, label: "Wrong" },
        relations: { users: [{ connect: { where: id(1) } }] },
      }),
      /not found/,
    );
    await admin
      .runner("Tenant")
      .create({ data: { id: other, label: "Other" } });
    await assert.rejects(
      admin.runner("Tenant").updateWhere({
        data: {},
        where: ({ field }) => qe.eq(field("id"), qe.value(other)),
        scopes: false,
        relations: { users: [{ connect: { where: id(1) } }] },
      }),
      /Cannot update context column/,
    );
    assert.equal((await row("settings_users", 1))[0], tenant);
  });
}
