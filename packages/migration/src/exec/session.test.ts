import type { DBClient } from "@kataori/db";
import { vi } from "vitest";
import { withSession } from "./session.js";

function fixture(value: unknown = true) {
  const session = {
    rawQuery: vi
      .fn()
      .mockResolvedValueOnce([{ acquired: value }])
      .mockResolvedValue([{ standard_conforming_strings: "on" }]),
    rawCommand: vi.fn().mockResolvedValue({}),
    discard: vi.fn().mockResolvedValue(undefined),
  };
  const client = {
    dialect: "postgres",
    supportsTransactionConnectionPolicy: true,
    transaction: vi.fn().mockResolvedValue(session),
  };
  return { session, client: client as unknown as DBClient };
}

test.each([true, 1, 1n, "1"])(
  "accepts lock result %p and discards reserved connection",
  async (value) => {
    const { session, client } = fixture(value);
    expect(await withSession(client, async () => 42)).toBe(42);
    expect(client.transaction).toHaveBeenCalledWith({ connection: "discard" });
    expect(session.discard).toHaveBeenCalledTimes(1);
  },
);

test.each([false, 0, "0", null, undefined])(
  "refuses lock result %p without running work",
  async (value) => {
    const { session, client } = fixture();
    session.rawQuery.mockReset().mockResolvedValue([{ acquired: value }]);
    const work = vi.fn();
    await expect(withSession(client, work)).rejects.toThrow("migration lock");
    expect(work).not.toHaveBeenCalled();
    expect(session.discard).toHaveBeenCalledTimes(1);
  },
);

test("a lost acquire response still discards the session; cleanup failures retain both errors", async () => {
  const { session, client } = fixture();
  const queryError = new Error("response lost");
  const cleanupError = new Error("cleanup failed");
  session.rawQuery.mockReset().mockRejectedValue(queryError);
  session.discard.mockRejectedValue(cleanupError);
  await expect(withSession(client, async () => 1)).rejects.toMatchObject({
    errors: [queryError, cleanupError],
  });
});

test.each([
  ["mysql", { mode: "STRICT_TRANS_TABLES", autocommit: 1 }, true],
  ["mysql", { mode: "", autocommit: "1" }, true],
  ["mysql", { mode: "", autocommit: 0 }, false],
  [
    "mysql",
    { mode: "STRICT_TRANS_TABLES,NO_BACKSLASH_ESCAPES", autocommit: 1 },
    false,
  ],
  ["postgres", { standard_conforming_strings: "off" }, false],
  ["postgres", {}, false],
] as const)(
  "validates %s session settings %p before work",
  async (dialect, settings, allowed) => {
    const { session, client } = fixture();
    Object.defineProperty(client, "dialect", { value: dialect });
    session.rawQuery
      .mockReset()
      .mockResolvedValueOnce([{ acquired: true }])
      .mockResolvedValueOnce([settings]);
    const work = vi.fn().mockResolvedValue("done");
    const result = withSession(client, work);
    if (allowed) {
      await expect(result).resolves.toBe("done");
      expect(work).toHaveBeenCalledWith(session);
    } else {
      await expect(result).rejects.toThrow("Migration SQL requires");
      expect(work).not.toHaveBeenCalled();
    }
    expect(session.rawCommand).toHaveBeenCalledWith("ROLLBACK");
    expect(session.rawQuery.mock.calls[0][0]).toContain(
      dialect === "mysql" ? "GET_LOCK(" : "pg_try_advisory_lock(",
    );
    expect(session.discard).toHaveBeenCalledTimes(1);
  },
);

test("unsupported clients and failed reservations never invoke work", async () => {
  const { client } = fixture();
  const work = vi.fn();
  Object.defineProperty(client, "supportsTransactionConnectionPolicy", {
    value: false,
    configurable: true,
  });
  await expect(withSession(client, work)).rejects.toThrow("discard policy");
  expect(client.transaction).not.toHaveBeenCalled();
  Object.defineProperty(client, "supportsTransactionConnectionPolicy", {
    value: true,
  });
  const failure = new Error("pool exhausted");
  vi.mocked(client.transaction).mockRejectedValue(failure);
  await expect(withSession(client, work)).rejects.toBe(failure);
  expect(work).not.toHaveBeenCalled();
});

test("failure to reset a reserved transaction prevents work and still discards it", async () => {
  const { client, session } = fixture();
  const failure = new Error("rollback connection lost");
  session.rawCommand.mockRejectedValue(failure);
  const work = vi.fn();
  await expect(withSession(client, work)).rejects.toBe(failure);
  expect(work).not.toHaveBeenCalled();
  expect(session.discard).toHaveBeenCalledTimes(1);
});

test("successful work cannot hide a discard failure", async () => {
  const { client, session } = fixture();
  const failure = new Error("discard failed");
  session.discard.mockRejectedValue(failure);
  const work = vi.fn().mockResolvedValue(42);
  await expect(withSession(client, work)).rejects.toBe(failure);
  expect(work).toHaveBeenCalledTimes(1);
});
