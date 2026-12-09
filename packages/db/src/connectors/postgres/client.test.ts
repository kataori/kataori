import type { PoolConfig } from "pg";
import { vi } from "vitest";
import { PostgresClient } from "./client.js";

const Pool = vi.hoisted(() => vi.fn<new (config: PoolConfig) => object>());
vi.mock("pg", async (load) => ({
  ...(await load<typeof import("pg")>()),
  Pool,
}));
function setup() {
  const connection = {
    query: vi
      .fn()
      .mockResolvedValue({ rows: [], rowCount: 0, command: "BEGIN" }),
    release: vi.fn(),
  };
  const pool = {
    query: vi
      .fn()
      .mockResolvedValue({ rows: [{ id: 1 }], rowCount: 1, command: "SELECT" }),
    connect: vi.fn().mockResolvedValue(connection),
    end: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
  };
  Pool.mockImplementation(
    class {
      query = pool.query;
      connect = pool.connect;
      end = pool.end;
      on = pool.on;
    },
  );
  const client = new PostgresClient({ database: "test" });
  return { client, pool, connection };
}
test("returns row arrays, command counts and generated insert IDs", async () => {
  const { client, pool } = setup();
  await expect(client.query`SELECT ${"a'b"}`).resolves.toEqual([{ id: 1 }]);
  expect(pool.query).toHaveBeenCalledWith("SELECT E'a''b'");
  pool.query.mockResolvedValueOnce({
    rows: [{ __kataori_insert_id: 7 }],
    rowCount: 1,
    command: "INSERT",
  } as never);
  await expect(client.rawCommand("INSERT")).resolves.toEqual({
    insertId: 7,
    affectedRows: 1,
    changedRows: 0,
  });
  pool.query.mockResolvedValueOnce({
    rows: [],
    rowCount: 2,
    command: "UPDATE",
  });
  await expect(client.rawCommand("UPDATE")).resolves.toEqual({
    insertId: 0,
    affectedRows: 2,
    changedRows: 2,
  });
});
test.each(["commit", "rollback"] as const)(
  "uses one pooled connection and returns it after %s",
  async (action) => {
    const { client, pool, connection } = setup();
    const tx = await client.transaction();
    expect(tx.sql).toBe(client.sql);
    await tx.query`SELECT ${"ok"}`;
    await tx[action]();
    await tx[action]();
    expect(connection.query.mock.calls.map((c) => c[0])).toEqual([
      "BEGIN",
      "SELECT E'ok'",
      action.toUpperCase(),
    ]);
    expect(connection.release).toHaveBeenCalledTimes(1);
    expect(pool.query).not.toHaveBeenCalled();
    await expect(tx.rawQuery("SELECT 1")).rejects.toThrow("finished");
  },
);
test("discards a connection when BEGIN fails", async () => {
  const { client, connection } = setup();
  connection.query.mockRejectedValueOnce(new Error("begin failed"));
  await expect(client.transaction()).rejects.toThrow("begin failed");
  expect(connection.release).toHaveBeenCalledWith(true);
});
test("discards a connection when COMMIT fails and can release the pool once", async () => {
  const { client, connection, pool } = setup();
  const tx = await client.transaction();
  expect(tx.sql).toBe(client.sql);
  connection.query.mockRejectedValueOnce(new Error("commit failed"));
  await expect(tx.commit()).rejects.toThrow("commit failed");
  expect(connection.release).toHaveBeenCalledWith(true);
  await client.release();
  await client.release();
  expect(client.isReleased()).toBe(true);
  expect(pool.end).toHaveBeenCalledTimes(1);
});

test("initializes one PostgreSQL pool for concurrent first queries", async () => {
  const { client, pool } = setup();
  expect(Pool).not.toHaveBeenCalled();
  await Promise.all([client.rawQuery("SELECT 1"), client.rawQuery("SELECT 2")]);
  expect(Pool).toHaveBeenCalledTimes(1);
  await client.release();
  expect(pool.end).toHaveBeenCalledTimes(1);
});

test("releasing an unused PostgreSQL client does not initialize a pool", async () => {
  const { client, pool } = setup();
  await client.release();
  await client.release();
  expect(Pool).not.toHaveBeenCalled();
  expect(pool.end).not.toHaveBeenCalled();
  await expect(client.rawQuery("SELECT 1")).rejects.toThrow("released");
});

test("explicit discard destroys a session instead of returning it to the pool", async () => {
  const { client, connection } = setup();
  const tx = await client.transaction();
  await tx.discard();
  await tx.rollback();
  await tx.discard();
  expect(connection.release).toHaveBeenCalledTimes(1);
  expect(connection.release).toHaveBeenCalledWith(true);
  await expect(tx.rawQuery("SELECT 1")).rejects.toThrow("finished");
});

test("bound PostgreSQL queries pass text and values separately without a statement name", async () => {
  const { client, pool } = setup();
  const text = "SELECT $1::bigint AS id, $2::text AS label";
  await expect(
    client.executeQuery({ text, values: [9007199254740993n, "a'\\文字"] }),
  ).resolves.toEqual([{ id: 1 }]);
  expect(pool.query).toHaveBeenCalledWith(text, [
    "9007199254740993",
    "a'\\文字",
  ]);
  await client.release();
  await expect(client.executeQuery({ text, values: [1, "x"] })).rejects.toThrow(
    "released",
  );
  expect(pool.query).toHaveBeenCalledTimes(1);
});

test("bound PostgreSQL commands preserve insert IDs and update counts", async () => {
  const { client, pool } = setup();
  pool.query.mockResolvedValueOnce({
    rows: [{ __kataori_insert_id: "9007199254740993" }],
    rowCount: 1,
    command: "INSERT",
  } as never);
  await expect(
    client.executeCommand({ text: "INSERT", values: [] }),
  ).resolves.toEqual({
    insertId: 9007199254740993n,
    affectedRows: 1,
    changedRows: 0,
  });
  pool.query.mockResolvedValueOnce({
    rows: [],
    rowCount: 2,
    command: "UPDATE",
  });
  await expect(
    client.executeCommand({ text: "UPDATE", values: [] }),
  ).resolves.toEqual({ insertId: 0, affectedRows: 2, changedRows: 2 });
});

test("bound PostgreSQL transactions share the session and can roll back after failure", async () => {
  const { client, pool, connection } = setup();
  const tx = await client.transaction();
  await tx.executeQuery({ text: "SELECT $1", values: [42] });
  expect(connection.query).toHaveBeenCalledWith("SELECT $1", [42]);
  connection.query.mockRejectedValueOnce(new Error("statement failed"));
  await expect(
    tx.executeCommand({ text: "INSERT $1", values: [null] }),
  ).rejects.toThrow("statement failed");
  expect(connection.release).not.toHaveBeenCalled();
  await tx.rollback();
  await expect(
    tx.executeQuery({ text: "SELECT $1", values: [1] }),
  ).rejects.toThrow("finished");
  await expect(
    tx.executeCommand({ text: "DELETE", values: [] }),
  ).rejects.toThrow("finished");
  expect(connection.release).toHaveBeenCalledTimes(1);
  expect(pool.query).not.toHaveBeenCalled();
});

test.each(["commit", "rollback"] as const)(
  "discard policy completes %s before destroying the PG session",
  async (action) => {
    const { client, connection } = setup();
    const options: { connection: "reuse" | "discard" } = {
      connection: "discard",
    };
    const pending = client.transaction(options);
    options.connection = "reuse";
    const tx = await pending;
    await tx[action]();
    await tx.discard();
    expect(connection.query.mock.calls.map((c) => c[0])).toEqual([
      "BEGIN",
      action.toUpperCase(),
    ]);
    expect(connection.release).toHaveBeenCalledTimes(1);
    expect(connection.release).toHaveBeenCalledWith(true);
    expect(connection.release.mock.invocationCallOrder[0]).toBeGreaterThan(
      connection.query.mock.invocationCallOrder[1],
    );
    await client.release();
  },
);

test("PostgreSQL preserves both BEGIN and release failures", async () => {
  const { client, connection } = setup();
  const begin = new Error("begin");
  const release = new Error("release");
  connection.query.mockRejectedValueOnce(begin);
  connection.release.mockImplementation(() => {
    throw release;
  });
  await expect(client.withTransaction(async () => 1)).rejects.toMatchObject({
    cause: begin,
    errors: [begin, release],
  });
  await client.release();
});

test("discard during a pending COMMIT removes a PostgreSQL session exactly once", async () => {
  const { client, connection } = setup();
  const tx = await client.transaction();
  let reply!: () => void;
  connection.query.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        reply = () => resolve({ rows: [], rowCount: 0, command: "COMMIT" });
      }),
  );
  const pending = tx.commit();
  await tx.discard();
  expect(connection.release).toHaveBeenCalledWith(true);
  reply();
  await pending;
  expect(connection.release).toHaveBeenCalledTimes(1);
});

test("cancelling PostgreSQL BEGIN removes the acquired session", async () => {
  const { client, connection } = setup();
  const abort = new AbortController();
  connection.query.mockImplementationOnce(() => {
    abort.abort();
    return new Promise(() => {});
  });
  await expect(
    client.withTransaction(async () => 1, { signal: abort.signal }),
  ).rejects.toMatchObject({ phase: "acquire", outcome: "notStarted" });
  expect(connection.release).toHaveBeenCalledTimes(1);
  expect(connection.release).toHaveBeenCalledWith(true);
});
