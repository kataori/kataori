import { QExpr as qe } from "@kataori/db";
import { vi } from "vitest";
import {
  createKataori,
  createQueryRunner,
  EntityBuilder,
  EntityNotFoundError,
  gql,
} from "../index.js";

function setup(dialect: "mysql" | "postgres" = "mysql") {
  const mapper = vi.fn((data: { name: string }) => ({ name: data.name }));
  const User = new EntityBuilder("User", "users", "id")
    .addColumn("id", gql.type("Int"), Number)
    .addColumn("name", gql.type("String"), String)
    .scope("tenant", ({ field }) => qe.eq(field("tenant_id"), qe.value(7)))
    .softDelete()
    .write({ update: mapper })
    .build();
  const response = { affectedRows: 0, changedRows: 0, insertId: 0 };
  const tx = {
    dialect,
    rawQuery: vi.fn().mockResolvedValue([[1]]),
    rawCommand: vi.fn().mockResolvedValue(response),
  };
  const events: string[] = [];
  const client = {
    dialect,
    rawQuery: vi.fn(),
    rawCommand: vi.fn(),
    withTransaction: vi.fn(
      async <T>(callback: (executor: typeof tx) => Promise<T>) => {
        events.push("begin");
        try {
          const result = await callback(tx);
          events.push("commit");
          return result;
        } catch (error) {
          events.push("rollback");
          throw error;
        }
      },
    ),
  };
  const provider = vi.fn(async () => client);
  const users = createQueryRunner({ User }, { client: provider })("User");
  return { User, users, mapper, tx, client, provider, events, response };
}

test.each(["mysql", "postgres"] as const)(
  "%s returning selects an updated projection on one transaction and preserves scopes",
  async (dialect) => {
    const { users, tx, client, provider, events } = setup(dialect);
    tx.rawQuery
      .mockResolvedValueOnce([[1]])
      .mockResolvedValueOnce([[1, "Alice"]]);
    const row = await users.update({
      data: { id: 1, name: "Alice" },
      returning: ["id", "name"],
      alias: "u",
    });
    expect(row).toEqual({ id: 1, name: "Alice" });
    expect(tx.rawQuery.mock.calls[0][0]).toContain("FOR UPDATE");
    for (const sql of [
      tx.rawQuery.mock.calls[0][0],
      tx.rawQuery.mock.calls[1][0],
      tx.rawCommand.mock.calls[0][0],
    ]) {
      expect(sql).toContain("tenant_id");
      expect(sql).toContain("deleted_at");
      expect(sql).toContain("u");
    }
    expect(provider).toHaveBeenCalledTimes(1);
    expect(client.rawQuery).not.toHaveBeenCalled();
    expect(client.rawCommand).not.toHaveBeenCalled();
    expect(events).toEqual(["begin", "commit"]);
  },
);

test("updateOrThrow succeeds when the existing row's values are unchanged", async () => {
  const { users, tx, response, events } = setup();
  expect(await users.updateOrThrow({ data: { id: 1, name: "Same" } })).toBe(
    response,
  );
  expect(tx.rawQuery).toHaveBeenCalledTimes(1);
  expect(tx.rawCommand).toHaveBeenCalledTimes(1);
  expect(events).toEqual(["begin", "commit"]);
});

test("missing returning update returns null; updateOrThrow rejects without invoking mapper or writes", async () => {
  const { users, tx, events, mapper } = setup();
  tx.rawQuery.mockResolvedValue([]);
  expect(
    await users.update({ data: { id: 1, name: "A" }, returning: ["name"] }),
  ).toBeNull();
  await expect(
    users.updateOrThrow({ data: { id: 1, name: "A" } }),
  ).rejects.toBeInstanceOf(EntityNotFoundError);
  await expect(
    users.updateOrThrow({ data: { id: 1, name: "A" }, returning: ["name"] }),
  ).rejects.toMatchObject({ code: "ENTITY_NOT_FOUND", entity: "User" });
  expect(tx.rawCommand).not.toHaveBeenCalled();
  expect(mapper).not.toHaveBeenCalled();
  expect(events).toEqual([
    "begin",
    "commit",
    "begin",
    "rollback",
    "begin",
    "rollback",
  ]);
});

test("required returning uses its projection and allows an empty selection", async () => {
  const { users, tx } = setup();
  tx.rawQuery.mockResolvedValueOnce([[1]]).mockResolvedValueOnce([["A", 1]]);
  expect(
    await users.updateOrThrow({
      data: { id: 1, name: "A" },
      returning: ["name"],
    }),
  ).toEqual({ name: "A" });
  tx.rawQuery.mockResolvedValue([[1]]);
  expect(
    await users.updateOrThrow({ data: { id: 1, name: "A" }, returning: [] }),
  ).toEqual({});
});

test.each([null, false, "name", {}])(
  "invalid returning %p cannot open a transaction",
  async (returning) => {
    const { users, provider } = setup();
    await expect(
      users.update({ data: { id: 1, name: "A" }, returning } as never),
    ).rejects.toThrow();
    expect(provider).not.toHaveBeenCalled();
  },
);

test("unknown projection fails before any SQL; ambiguous primary keys fail before update", async () => {
  const { users, tx } = setup();
  await expect(
    users.update({
      data: { id: 1, name: "A" },
      returning: ["missing"],
    } as never),
  ).rejects.toThrow();
  expect(tx.rawQuery).not.toHaveBeenCalled();
  tx.rawQuery.mockResolvedValue([[1], [1]]);
  await expect(
    users.updateOrThrow({ data: { id: 1, name: "A" } }),
  ).rejects.toThrow("exactly one row");
  expect(tx.rawCommand).not.toHaveBeenCalled();
});

test("returning rolls back if the updated row becomes invisible", async () => {
  const { users, tx, events } = setup();
  tx.rawQuery.mockResolvedValueOnce([[1]]).mockResolvedValueOnce([]);
  await expect(
    users.update({ data: { id: 1, name: "A" }, returning: ["name"] }),
  ).rejects.toBeInstanceOf(EntityNotFoundError);
  expect(tx.rawCommand).toHaveBeenCalledTimes(1);
  expect(events).toEqual(["begin", "rollback"]);
});

test("SQL and decoding failures propagate and roll back", async () => {
  const { User, users, tx, client, events } = setup();
  const failure = new Error("write failure");
  tx.rawCommand.mockRejectedValueOnce(failure);
  await expect(
    users.updateOrThrow({ data: { id: 1, name: "A" } }),
  ).rejects.toBe(failure);
  const decodeFailure = new Error("decode failure");
  const Broken = new EntityBuilder("Broken", "users", "id")
    .addColumn("id", gql.type("Int"), Number)
    .addColumn("name", gql.type("String"), () => {
      throw decodeFailure;
    })
    .write({ update: (data: { name: string }) => data })
    .build();
  tx.rawQuery.mockResolvedValueOnce([[1]]).mockResolvedValueOnce([["A", 1]]);
  await expect(
    createQueryRunner(
      { User, Broken },
      { client },
    )("Broken").update({ data: { id: 1, name: "A" }, returning: ["name"] }),
  ).rejects.toBe(decodeFailure);
  expect(events).toEqual(["begin", "rollback", "begin", "rollback"]);
});

test("ALS reuses the active transaction and explicit client overrides remain independent", async () => {
  const { User, tx, client } = setup();
  const override = setup();
  const app = createKataori({ entities: { User }, client });
  await app.run({}, () =>
    app.transaction(async () => {
      await app.runner("User").updateOrThrow({ data: { id: 1, name: "A" } });
      await app
        .runner("User")
        .withClient(override.client)
        .updateOrThrow({ data: { id: 1, name: "B" } });
      expect(tx.rawCommand).toHaveBeenCalledTimes(1);
      expect(override.tx.rawCommand).toHaveBeenCalledTimes(1);
    }),
  );
  expect(client.withTransaction).toHaveBeenCalledTimes(1);
  expect(override.client.withTransaction).toHaveBeenCalledTimes(1);
});

test("a standalone context parser is evaluated once and scope overrides apply to every statement", async () => {
  const { User, client, tx } = setup();
  const context = vi.fn((raw: unknown) => {
    if (raw !== "request") throw new Error("parsed twice");
    return { tenant: 7 };
  });
  const users = createQueryRunner({ User }, { client, context })("User");
  tx.rawQuery.mockResolvedValueOnce([[1]]).mockResolvedValueOnce([["A", 1]]);
  await users.updateOrThrow({
    ctx: "request" as never,
    data: { id: 1, name: "A" },
    returning: ["name"],
    scopes: { disable: ["softDelete"] },
  });
  expect(context).toHaveBeenCalledTimes(1);
  for (const sql of [
    ...tx.rawQuery.mock.calls.map((c) => c[0]),
    ...tx.rawCommand.mock.calls.map((c) => c[0]),
  ]) {
    expect(sql).not.toContain("deleted_at");
    expect(sql).toContain("tenant_id");
  }
});

test("multi-statement updates require transaction support before SQL", async () => {
  const { User, tx } = setup();
  const users = createQueryRunner({ User }, { client: tx })("User");
  await expect(
    users.updateOrThrow({ data: { id: 1, name: "A" } }),
  ).rejects.toThrow("supporting withTransaction");
  await expect(
    users.update({ data: { id: 1, name: "A" }, returning: ["name"] }),
  ).rejects.toThrow("supporting withTransaction");
  expect(tx.rawQuery).not.toHaveBeenCalled();
  expect(tx.rawCommand).not.toHaveBeenCalled();
});
