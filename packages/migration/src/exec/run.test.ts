import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSqlGenerator, type DBClient } from "@kataori/db";
import { column, table } from "@kataori/db/schema";
import { vi } from "vitest";
import { writeMigration } from "../cli/history.js";
import type { MigrationEntry } from "../history.js";
import { runDatabaseCommand, runMigrations } from "./run.js";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "kataori-apply-unit-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});
const config = () => ({
  dialect: "postgres" as const,
  outDir: directory,
  tables: [table("things", { id: column.integer() })],
});
function connection(dialect: "mysql" | "postgres" = "postgres") {
  const session = {
    dialect,
    sql: createSqlGenerator(dialect),
    rawQuery: vi
      .fn()
      .mockImplementation(async (query: string) =>
        query.includes("acquired")
          ? [{ acquired: true }]
          : query.startsWith("SHOW")
            ? [{ standard_conforming_strings: "on" }]
            : query.includes("autocommit")
              ? [{ mode: "", autocommit: 1 }]
              : [],
      ),
    rawCommand: vi.fn().mockResolvedValue({}),
    discard: vi.fn().mockResolvedValue(undefined),
  };
  const client = {
    dialect,
    supportsTransactionConnectionPolicy: true,
    transaction: vi.fn().mockResolvedValue(session),
    release: vi.fn().mockResolvedValue(undefined),
  };
  return {
    session,
    client: client as unknown as DBClient,
    connect: () => client as unknown as DBClient,
  };
}

test("commit uncertainty is not converted into failed/retried and the client is released", async () => {
  await writeMigration(config(), "init");
  const { session, client, connect } = connection();
  session.rawCommand.mockImplementation(async (sql: string) => {
    if (sql === "COMMIT") throw new Error("lost commit response");
    return {};
  });
  await expect(
    runDatabaseCommand({ ...config(), connect }, { command: "migrate" }),
  ).rejects.toThrow("outcome is unknown");
  const sql = session.rawCommand.mock.calls.map(([text]) => text).join("\n");
  expect(sql).toContain("'running'");
  expect(sql).not.toContain("'failed'");
  expect(session.discard).toHaveBeenCalledTimes(1);
  expect(client.release).toHaveBeenCalledTimes(1);
});

test("ordinary failures rollback before recording failure", async () => {
  await writeMigration(config(), "init");
  const { session, connect } = connection();
  session.rawCommand.mockImplementation(async (sql: string) => {
    if (sql.startsWith('CREATE TABLE "things"')) throw new Error("DDL failed");
    return {};
  });
  await expect(
    runDatabaseCommand({ ...config(), connect }, { command: "migrate" }),
  ).rejects.toThrow("DDL failed");
  const sql = session.rawCommand.mock.calls.map(([text]) => text);
  expect(sql.at(-2)).toBe("ROLLBACK");
  expect(sql.at(-1)).toContain("'failed'");
});

test("mismatched dialect releases the client without reserving a connection", async () => {
  const { client, connect } = connection();
  await expect(
    runDatabaseCommand(
      { ...config(), dialect: "mysql", connect },
      { command: "migrate" },
    ),
  ).rejects.toThrow("different dialects");
  expect(client.transaction).not.toHaveBeenCalled();
  expect(client.release).toHaveBeenCalledTimes(1);
});

function entry(dialect: "mysql" | "postgres" = "postgres"): MigrationEntry {
  return {
    name: "000001_init",
    checksum: "original-checksum",
    sql: "CREATE TABLE things (id INTEGER); INSERT INTO things VALUES (1);",
    snapshot: { version: 1, dialect, tables: [] },
  };
}

test.each(["mysql", "postgres"] as const)(
  "%s stops at a failed statement without executing the next migration",
  async (dialect) => {
    const { session, client, connect } = connection(dialect);
    const failure = new Error("DDL rejected");
    session.rawCommand.mockImplementation(async (sql: string) => {
      if (sql.startsWith("CREATE TABLE things")) throw failure;
      return {};
    });
    const first = entry(dialect);
    await expect(
      runMigrations(
        { dialect, connect },
        [
          first,
          {
            ...first,
            name: "000002_next",
            sql: "CREATE TABLE next (id INTEGER)",
          },
        ],
        { command: "migrate" },
      ),
    ).rejects.toMatchObject({ cause: failure, errors: [failure] });
    const commands = session.rawCommand.mock.calls.map(([sql]) => sql);
    expect(commands.join("\n")).not.toContain("INSERT INTO things");
    expect(commands.join("\n")).not.toContain("000002_next");
    expect(commands.at(-1)).toContain("'failed'");
    expect(commands.filter((sql) => sql === "ROLLBACK")).toHaveLength(
      dialect === "postgres" ? 2 : 1,
    );
    expect(commands.includes("BEGIN")).toBe(dialect === "postgres");
    expect(session.discard).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledTimes(1);
  },
);

test.each(["ROLLBACK", "status"])(
  "retains the original error when failure cleanup fails at %s",
  async (stage) => {
    const { session, client, connect } = connection();
    const failure = new Error("DDL rejected");
    const cleanup = new Error("cleanup rejected");
    let ddlFailed = false;
    session.rawCommand.mockImplementation(async (sql: string) => {
      if (sql.startsWith("CREATE TABLE things")) {
        ddlFailed = true;
        throw failure;
      }
      if (
        ddlFailed &&
        (stage === "ROLLBACK" ? sql === "ROLLBACK" : sql.includes("'failed'"))
      )
        throw cleanup;
      return {};
    });
    await expect(
      runMigrations({ dialect: "postgres", connect }, [entry()], {
        command: "migrate",
      }),
    ).rejects.toMatchObject({ cause: failure, errors: [failure, cleanup] });
    if (stage === "ROLLBACK")
      expect(session.rawCommand.mock.calls.flat().join("\n")).not.toContain(
        "'failed'",
      );
    expect(session.discard).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledTimes(1);
  },
);

test.each([false, true])(
  "propagates client release failure (work also fails: %s)",
  async (workFails) => {
    const { session, client, connect } = connection();
    const failure = new Error("ledger unavailable");
    const cleanup = new Error("release failed");
    if (workFails) session.rawCommand.mockRejectedValue(failure);
    vi.mocked(client.release).mockRejectedValue(cleanup);
    const result = runMigrations({ dialect: "postgres", connect }, [], {
      command: "status",
    });
    if (workFails)
      await expect(result).rejects.toMatchObject({
        cause: failure,
        errors: [failure, cleanup],
      });
    else await expect(result).rejects.toBe(cleanup);
    expect(client.release).toHaveBeenCalledTimes(1);
  },
);

test.each([
  [
    "dialect",
    { snapshot: { version: 1, dialect: "mysql", tables: [] } },
    "different dialects",
  ],
  ["SQL history table", { sql: "DELETE FROM _kataori_migrations" }, "reserved"],
  [
    "snapshot history table",
    {
      snapshot: {
        version: 1,
        dialect: "postgres",
        tables: [{ name: "_KATAORI_MIGRATIONS" }],
      },
    },
    "reserved",
  ],
  ["empty SQL", { sql: "-- only a comment" }, "Empty migration"],
  ["transaction control", { sql: "COMMIT" }, "transaction"],
] as const)(
  "invalid later %s fails before connecting or applying valid earlier entries",
  async (_label, override, message) => {
    const connect = vi.fn();
    await expect(
      runMigrations(
        { dialect: "postgres", connect },
        [
          entry(),
          { ...entry(), ...override, name: "000002_next" } as MigrationEntry,
        ],
        { command: "migrate" },
      ),
    ).rejects.toThrow(new RegExp(message, "i"));
    expect(connect).not.toHaveBeenCalled();
  },
);

test.each(["running", "failed"] as const)(
  "an incomplete %s migration cannot be replayed automatically",
  async (status) => {
    const { session, connect } = connection();
    const first = entry();
    const query = session.rawQuery.getMockImplementation()!;
    session.rawQuery.mockImplementation(async (sql: string) =>
      sql.startsWith("SELECT name")
        ? [{ name: first.name, checksum: first.checksum, status }]
        : query(sql),
    );
    await expect(
      runMigrations({ dialect: "postgres", connect }, [first], {
        command: "migrate",
      }),
    ).rejects.toThrow("resolve before retrying");
    expect(session.rawCommand.mock.calls.flat().join("\n")).not.toContain(
      "CREATE TABLE things",
    );
  },
);

test.each(["pending", "running", "failed", "applied"] as const)(
  "status --check reports %s without applying migration SQL",
  async (status) => {
    const { session, connect, client } = connection();
    const first = entry();
    const original = session.rawQuery.getMockImplementation()!;
    session.rawQuery.mockImplementation(async (sql: string) =>
      sql.startsWith("SELECT name") && status !== "pending"
        ? [{ name: first.name, checksum: first.checksum, status }]
        : original(sql),
    );
    const result = runMigrations({ dialect: "postgres", connect }, [first], {
      command: "status",
      check: true,
    });
    if (status === "applied")
      await expect(result).resolves.toEqual(["applied " + first.name]);
    else await expect(result).rejects.toThrow(first.name + " is " + status);
    expect(session.rawCommand.mock.calls.flat().join("\n")).not.toContain(
      "CREATE TABLE things",
    );
    expect(client.release).toHaveBeenCalled();
  },
);

test("seed discovery and invalid selection never read history or open a client", async () => {
  const connect = vi.fn();
  const run = vi.fn();
  const settings = {
    ...config(),
    outDir: path.join(directory, "missing"),
    connect,
    seeds: [
      { name: "first", run },
      { name: "second", run },
    ],
  };
  await expect(
    runDatabaseCommand(settings, { command: "seed", list: true }),
  ).resolves.toEqual(["first", "second"]);
  await expect(
    runDatabaseCommand(settings, {
      command: "seed",
      list: true,
      name: "first",
    }),
  ).rejects.toThrow("Choose a seed name or --list");
  await expect(
    runDatabaseCommand(settings, { command: "seed", name: "other" }),
  ).rejects.toThrow("Unknown seed: other");
  await expect(
    runDatabaseCommand({ ...settings, seeds: [] }, { command: "seed" }),
  ).resolves.toEqual(["No seeds configured."]);
  expect(connect).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

test("baseline rejects data migrations before acquiring a connection", async () => {
  const connect = vi.fn();
  const initial = await writeMigration(config(), "initial");
  await expect(
    runMigrations(
      { dialect: "postgres", connect },
      [
        {
          ...entry(),
          name: "000001_initial",
          snapshot: initial.plan.snapshot,
          sql: initial.plan.sql + "\nINSERT INTO things (id) VALUES (1);",
        },
      ],
      { command: "baseline", name: "000001_initial" },
    ),
  ).rejects.toThrow("schema-only");
  expect(connect).not.toHaveBeenCalled();
});

test.each(["running", "failed"])(
  "baseline preserves an existing %s ledger entry",
  async (status) => {
    const initial = await writeMigration(config(), "initial");
    const first = {
      ...entry(),
      snapshot: initial.plan.snapshot,
      sql: initial.plan.sql,
    };
    const { connect, session } = connection();
    const query = session.rawQuery.getMockImplementation()!;
    session.rawQuery.mockImplementation(async (sql: string) => {
      if (sql.startsWith("SELECT 1 FROM pg_catalog.pg_class"))
        return [{ exists: true }];
      if (sql.startsWith("SELECT name, checksum, status"))
        return [{ name: first.name, checksum: first.checksum, status }];
      return query(sql);
    });
    await expect(
      runMigrations({ dialect: "postgres", connect }, [first], {
        command: "baseline",
        name: first.name,
      }),
    ).rejects.toThrow("empty ledger");
    expect(session.rawCommand.mock.calls.flat()).toEqual(["ROLLBACK"]);
  },
);
