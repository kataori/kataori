import { QExpr as qe } from "@kataori/db";
import { vi } from "vitest";
import {
  createKataori,
  createQueryRunner,
  EntityBuilder,
  gql,
} from "../index.js";

const response = { affectedRows: 1, changedRows: 1, insertId: 0 };
function setup(dialect: "mysql" | "postgres" = "mysql") {
  const mapper = vi.fn((data: { name: string }) => ({ name: data.name }));
  const User = new EntityBuilder("User", "users", "user_id")
    .addColumn("id", gql.type("Int"), Number, "user_id")
    .write({ update: mapper })
    .scope("tenant", ({ field }) => qe.eq(field("tenant_id"), qe.value(7)))
    .softDelete()
    .build();
  const rawCommand = vi.fn().mockResolvedValue(response);
  const client = { dialect, rawCommand, rawQuery: vi.fn() };
  const provider = vi.fn(async () => client);
  return {
    User,
    mapper,
    client,
    rawCommand,
    provider,
    users: createQueryRunner({ User }, { client: provider })("User"),
  };
}

test.each(["mysql", "postgres"] as const)(
  "%s update selects the mapped primary key, respects scopes and returns the driver response",
  async (dialect) => {
    const { users, rawCommand, mapper } = setup(dialect);
    const data = { user_id: 2, name: "O'Reilly" };
    expect(await users.update({ data, alias: "u" })).toBe(response);
    const sql = rawCommand.mock.calls[0][0]
      .replace(/[`"\n\t]/g, "")
      .replace(/\s+/g, " ");
    expect(sql).toContain("UPDATE users AS u SET name =");
    expect(sql).toContain("u.user_id = 2");
    expect(sql).toContain("u.tenant_id = 7");
    expect(sql).toContain("u.deleted_at IS NULL");
    expect(mapper).toHaveBeenCalledWith(data, expect.anything());
    expect(data).toEqual({ user_id: 2, name: "O'Reilly" });
    await users.update({ data, scopes: { disable: ["softDelete"] } });
    expect(rawCommand.mock.calls[1][0]).not.toContain("deleted_at");
    expect(rawCommand.mock.calls[1][0]).toContain("tenant_id");
    await users.update({ data, scopes: false });
    expect(rawCommand.mock.calls[2][0]).not.toContain("tenant_id");
    expect(rawCommand.mock.calls[2][0]).toContain("user_id");
    await users.update({ data });
    expect(rawCommand.mock.calls[3][0]).toContain("deleted_at");
  },
);

test.each([
  undefined,
  null,
  [],
  1,
  {},
  { id: 1 },
  { user_id: null },
  { user_id: undefined },
  { user_id: NaN },
  { user_id: Infinity },
  { user_id: 9007199254740992 },
  { user_id: {} },
  { user_id: new Date(NaN) },
  Object.create({ user_id: 1 }),
])("invalid update data %p fails before mapper or client", async (data) => {
  const { users, mapper, provider } = setup();
  await expect(users.update({ data: data as never })).rejects.toThrow();
  expect(mapper).not.toHaveBeenCalled();
  expect(provider).not.toHaveBeenCalled();
});

test("update rejects where even through a variable or with undefined", async () => {
  const { users, provider } = setup();
  for (const where of [undefined, qe.raw("1=1")])
    await expect(
      users.update({ data: { user_id: 1, name: "A" }, where } as never),
    ).rejects.toThrow("use updateWhere");
  expect(provider).not.toHaveBeenCalled();
});

test.each(["mysql", "postgres"] as const)(
  "%s composite keys keep all components and exact bigint/decimal values",
  async (dialect) => {
    const { client, rawCommand } = setup(dialect);
    const Row = new EntityBuilder("Row", "rows", ["tenant_id", "row_id"])
      .addColumn("name", gql.type("String"), String)
      .primaryKey({
        tenant_id: String,
        row_id: (raw: unknown) => {
          if (typeof raw !== "bigint") throw new Error("bigint required");
          return raw;
        },
      })
      .write({ update: (data: { name: string }) => ({ name: data.name }) })
      .build();
    const rows = createQueryRunner({ Row }, { client })("Row");
    const data = {
      tenant_id: "9007199254740993.01",
      row_id: 9007199254740993n,
      name: "A",
    };
    await rows.update({ data });
    expect(rawCommand.mock.calls[0][0]).toContain("9007199254740993.01");
    expect(rawCommand.mock.calls[0][0]).toContain("9007199254740993");
    expect(rawCommand.mock.calls[0][0]).toContain("AND");
    await expect(
      rows.update({ data: { row_id: 1n, name: "A" } } as never),
    ).rejects.toThrow("tenant_id");
    await expect(
      rows.update({ data: { ...data, row_id: "1" } } as never),
    ).rejects.toThrow("bigint required");
    expect(rawCommand).toHaveBeenCalledTimes(1);
  },
);

test.each(["mysql", "postgres"] as const)(
  "%s snapshots Date and Buffer keys before awaiting a mapper",
  async (dialect) => {
    const { client, rawCommand } = setup(dialect);
    const date = new Date("2026-01-02T03:04:05Z");
    const bytes = Buffer.from("abc");
    const Row = new EntityBuilder("Row", "rows", ["at", "token"])
      .addColumn("name", gql.type("String"), String)
      .write({
        update: async (_data: { name: string }) => {
          await Promise.resolve();
          date.setUTCFullYear(2030);
          bytes.fill(0);
          return { name: "A" };
        },
      })
      .build();
    await createQueryRunner(
      { Row },
      { client },
    )("Row").update({ data: { at: date, token: bytes, name: "A" } });
    const sql = rawCommand.mock.calls[0][0];
    expect(sql).toContain("2026-01-02");
    expect(sql).not.toContain("2030");
    expect(sql).toContain("616263");
  },
);

test("mapper keys are stripped from assignments and changing a selector is rejected before client access", async () => {
  const { client, rawCommand } = setup();
  const data = { id: 1, name: "A" };
  const User = new EntityBuilder("User", "users", "id")
    .addColumn("id", gql.type("Int"), Number)
    .write({ update: (input: { id: number; name: string }) => input })
    .build();
  await createQueryRunner({ User }, { client })("User").update({ data });
  expect(rawCommand.mock.calls[0][0]).toMatch(/SET `name` = 'A' WHERE/);
  expect(data).toEqual({ id: 1, name: "A" });
  const Bad = new EntityBuilder("Bad", "users", "id")
    .addColumn("id", gql.type("Int"), Number)
    .write({ update: (_input: { name: string }) => ({ id: 2, name: "B" }) })
    .build();
  const provider = vi.fn();
  await expect(
    createQueryRunner(
      { Bad },
      { client: provider },
    )("Bad").update({ data: { id: 1, name: "A" } }),
  ).rejects.toThrow("cannot change primary keys");
  expect(provider).not.toHaveBeenCalled();
});

test("missing rows and SQL errors keep their response semantics; ALS and explicit clients are honored", async () => {
  const { User, client, rawCommand } = setup();
  const transaction = {
    rawQuery: vi.fn(),
    rawCommand: vi.fn().mockResolvedValue(response),
  };
  const manager = {
    ...client,
    withTransaction: async (callback: (tx: typeof transaction) => unknown) =>
      callback(transaction),
  };
  const app = createKataori({ entities: { User }, client: manager });
  const data = { user_id: 1, name: "A" };
  await app.run({}, () =>
    app.transaction(async () => {
      await app.runner("User").update({ data });
      expect(transaction.rawCommand).toHaveBeenCalledTimes(1);
      expect(rawCommand).not.toHaveBeenCalled();
      await app.runner("User").withClient(client).update({ data });
      expect(rawCommand).toHaveBeenCalledTimes(1);
    }),
  );
  const users = createQueryRunner({ User }, { client })("User");
  const empty = { ...response, affectedRows: 0, changedRows: 0 };
  rawCommand.mockResolvedValue(empty);
  expect(await users.update({ data })).toBe(empty);
  const failure = new Error("SQL failure");
  rawCommand.mockRejectedValue(failure);
  await expect(users.update({ data })).rejects.toBe(failure);
});
