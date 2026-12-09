import { vi } from "vitest";
import type { DBClient } from "./connectors/dbClient.js";
import { column, table } from "./schema.js";
import {
  createTestFactory,
  insertWithChildren,
  withTestTransaction,
} from "./testing.js";

test("physical rows use parsed values, fresh defaults, and a sequence local to the factory", () => {
  const schema = table("examples", {
    id: column.uuidv7(),
    ref: column.uuid(),
    label: column.varchar(1),
    name: column.text(),
    amount: column.decimal(2, 2),
    value: column.bigint(),
    small: column.smallint(),
    tiny: column.tinyint(),
    active: column.boolean().default(false),
    created: column.timestamp(),
    optional: column.boolean().nullable(),
  });
  const factory = createTestFactory(schema, (n) => ({ name: "name" + n }));
  const [one, two] = factory.buildMany(2);
  expect(one).toMatchObject({
    label: "1",
    name: "name1",
    amount: "0",
    value: "1",
    small: 1,
    tiny: 1,
    active: false,
    created: "2000-01-01 00:00:00",
    optional: null,
  });
  expect(one.id[14]).toBe("7");
  expect(two.id).not.toBe(one.id);
  expect(two.ref).not.toBe(one.ref);
  expect(two.name).toBe("name2");
  expect(factory.build({ name: "custom" }).name).toBe("custom");
  expect(createTestFactory(schema).build().label).toBe("1");
  expect(factory.buildMany(0)).toEqual([]);
  expect(() => factory.buildMany(-1)).toThrow();
  expect(() => factory.build({ label: "too long" })).toThrow();
  expect(() => factory.build({ other: true } as never)).toThrow(
    "Unknown fixture column",
  );
});

test("foreign keys require a parent or an explicit default", () => {
  const key = {
    columns: ["parent"],
    references: { table: "parents", columns: ["id"] },
  } as const;
  const factory = createTestFactory(
    table(
      "children",
      { parent: column.integer() },
      { foreignKeys: { fk: key } },
    ),
  );
  expect(() => factory.build()).toThrow("children.parent");
  expect(factory.build({ parent: 9 })).toEqual({ parent: 9 });
  const optional = createTestFactory(
    table(
      "children",
      { parent: column.uuidv7().nullable() },
      { foreignKeys: { fk: key } },
    ),
  );
  expect(optional.build()).toEqual({ parent: null });
});

test.each(["mysql", "postgres"] as const)(
  "insert binds overrides and defers identity and literal defaults on %s",
  async (dialect) => {
    const factory = createTestFactory(
      table(
        "users",
        {
          id: column.integer().autoIncrement(),
          name: column.text(),
          active: column.boolean().default(false),
        },
        { primaryKey: ["id"] },
      ),
    );
    const executeCommand = vi.fn().mockResolvedValue({ affectedRows: 1 });
    const client = {
      dialect,
      supportsParameterizedStatements: true,
      executeCommand,
      rawCommand: vi.fn(),
      rawQuery: vi.fn(),
    };
    await factory.insert(client, { name: "O'Neil" });
    const [statement] = executeCommand.mock.calls[0];
    expect(statement.values).toEqual(["O'Neil"]);
    expect(statement.text).toContain("DEFAULT");
    if (dialect === "postgres")
      expect(statement.text).toContain('RETURNING "id"');
    expect(statement.text).not.toContain("O'Neil");
    await factory.insert(client, { id: 9, active: true });
    expect(executeCommand.mock.calls[1][0].values).toEqual([9, "name_2", true]);
  },
);

test("test transaction rolls back success and preserves callback, SQL and rollback failures", async () => {
  const tx = {
    commit: vi.fn(),
    rollback: vi.fn(),
    discard: vi.fn(),
    rawQuery: vi.fn().mockRejectedValue(new Error("bad query")),
  };
  const client = { transaction: async () => tx } as unknown as DBClient;
  await expect(withTestTransaction(client, async () => 42)).resolves.toBe(42);
  const failure = new Error("assertion");
  await expect(
    withTestTransaction(client, async () => {
      throw failure;
    }),
  ).rejects.toBe(failure);
  await expect(
    withTestTransaction(client, async (db) => {
      await db.rawQuery("test").catch(() => {});
    }),
  ).rejects.toThrow("bad query");
  tx.rollback.mockRejectedValueOnce(new Error("rollback"));
  await expect(withTestTransaction(client, async () => 1)).rejects.toThrow(
    "rollback",
  );
  expect(tx.rollback).toHaveBeenCalledTimes(4);
  expect(tx.discard).toHaveBeenCalledTimes(1);
  expect(tx.commit).not.toHaveBeenCalled();
});

test("related fixtures propagate exact generated keys, select named relations and roll back failed groups", async () => {
  const parent = createTestFactory(
    table(
      "parents",
      { id: column.bigint().autoIncrement(), code: column.uuidv7() },
      { primaryKey: ["id"] },
    ),
  );
  const reference = { table: "parents", columns: ["id", "code"] };
  const children = createTestFactory(
    table(
      "children",
      {
        id: column.uuidv7(),
        owner: column.bigint(),
        ref: column.uuid(),
        alternate: column.bigint().nullable(),
      },
      {
        foreignKeys: {
          owner: { columns: ["owner", "ref"], references: reference },
          alternate: {
            columns: ["alternate"],
            references: { table: "parents", columns: ["id"] },
          },
        },
      },
    ),
  );
  const insertId = 9007199254740993n;
  const transaction = {
    dialect: "postgres",
    rawCommand: vi.fn().mockResolvedValue({ affectedRows: 1, insertId }),
    rollback: vi.fn(),
    commit: vi.fn(),
  };
  const client = {
    transaction: async () => transaction,
  } as unknown as DBClient;
  const group = { parent, children, foreignKey: "owner", rows: [{}, {}] };
  const { parent: row, children: linked } = await withTestTransaction(
    client,
    (tx) => insertWithChildren(tx, group),
  );
  expect(row.id).toBe(String(insertId));
  expect(linked.map((r) => [r.owner, r.ref])).toEqual(
    Array(2).fill([row.id, row.code]),
  );
  expect(linked[0].id).not.toBe(linked[1].id);
  expect(transaction.rawCommand).toHaveBeenCalledTimes(3);
  for (const [options, message] of [
    [{ ...group, foreignKey: undefined }, "Specify foreignKey"],
    [{ ...group, foreignKey: "missing" }, "No matching foreign key"],
    [{ ...group, rows: [{ owner: "5" }] }, "supplied by parent"],
  ] as const) {
    await expect(
      withTestTransaction(client, (tx) => insertWithChildren(tx, options)),
    ).rejects.toThrow(message);
  }
  expect(transaction.rawCommand).toHaveBeenCalledTimes(3);
  // Even when user code catches a validation failure after the parent insert,
  // the managed transaction must still roll back.
  await expect(
    withTestTransaction(client, async (tx) => {
      await insertWithChildren(tx, {
        ...group,
        rows: [{ id: "invalid" }],
      }).catch(() => {});
    }),
  ).rejects.toThrow("UUID");
  expect(transaction.rawCommand).toHaveBeenCalledTimes(4);
  expect(transaction.rollback).toHaveBeenCalledTimes(5);
});
