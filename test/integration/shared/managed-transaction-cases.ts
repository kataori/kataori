import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { DBClient } from "@kataori/db";
import {
  TransactionCommitError,
  type TransactionExecutor,
  type TransactionOptions,
} from "@kataori/db";
import { MysqlClient, MysqlPoolClient } from "@kataori/db/mysql";
import { PostgresClient } from "@kataori/db/postgres";
import {
  mysqlTestPort,
  postgresTestPort,
} from "../../helpers/databasePorts.js";

type Dialect = "mysql" | "postgres";
function insertRow(tx: TransactionExecutor, id: number, label: string) {
  return tx.command`INSERT INTO managed_rows (id, label) VALUES (${id}, ${label})`;
}

async function withDatabase(
  dialect: Dialect,
  limit: number,
  run: (client: DBClient, admin: DBClient) => Promise<void>,
) {
  const database = `kataori_managed_${randomUUID().replace(/-/g, "")}`;
  const mysql = {
    host: process.env.TEST_DB_HOST ?? "127.0.0.1",
    port: mysqlTestPort,
    user: process.env.TEST_DB_USER ?? "root",
    password: process.env.TEST_DB_PASSWORD ?? "",
    connectTimeout: 5000,
  };
  const pg = {
    host: process.env.TEST_PG_HOST ?? "127.0.0.1",
    port: postgresTestPort,
    user: process.env.TEST_PG_USER ?? "postgres",
    password: process.env.TEST_PG_PASSWORD ?? "",
    connectionTimeoutMillis: 5000,
  };
  const admin =
    dialect === "mysql"
      ? new MysqlClient(mysql)
      : new PostgresClient({ ...pg, database: "postgres" });
  const client =
    dialect === "mysql"
      ? new MysqlPoolClient({ ...mysql, database, connectionLimit: limit })
      : new PostgresClient({ ...pg, database, max: limit });
  let created = false;
  try {
    await admin.rawCommand(`CREATE DATABASE ${admin.sql.escapeId(database)}`);
    created = true;
    await client.rawCommand(
      "CREATE TABLE managed_rows (id INTEGER PRIMARY KEY, label VARCHAR(100))",
    );
    await client.rawCommand(
      "INSERT INTO managed_rows VALUES (1,'seed'),(2,'seed'),(3,'seed')",
    );
    await run(client, admin);
  } finally {
    await client.release();
    try {
      if (created)
        await admin.rawCommand(`DROP DATABASE ${admin.sql.escapeId(database)}`);
    } finally {
      await admin.release();
    }
  }
}
const identity = (dialect: Dialect) =>
  dialect === "mysql"
    ? "SELECT CONNECTION_ID() AS id"
    : "SELECT pg_backend_pid() AS id";
const state = (dialect: Dialect) =>
  dialect === "mysql"
    ? "SELECT @@SESSION.time_zone AS setting, @kataori_managed AS marker"
    : "SELECT current_setting('application_name') AS setting";
async function changeSession(tx: TransactionExecutor, dialect: Dialect) {
  if (dialect === "mysql") {
    await tx.rawCommand("SET SESSION time_zone = '+03:00'");
    await tx.rawCommand("SET @kataori_managed = 'residual'");
  } else
    await tx.rawCommand(
      "SET SESSION application_name = 'kataori-managed-session'",
    );
  await tx.rawCommand("CREATE TEMPORARY TABLE managed_temp (id INTEGER)");
}

export async function verifyManagedTransactions(dialect: Dialect) {
  await withDatabase(dialect, 1, async (client, admin) => {
    const initialId = String((await client.rawQuery(identity(dialect)))[0].id);
    let old!: TransactionExecutor;
    const result = await client.withTransaction(async (tx) => {
      old = tx;
      for (const key of [
        "commit",
        "rollback",
        "discard",
        "transaction",
        "release",
      ])
        assert.equal(key in tx, false);
      await insertRow(tx, 10, "created");
      await tx.rawCommand(
        "UPDATE managed_rows SET label='updated' WHERE id=10",
      );
      assert.equal(
        (await tx.rawQuery("SELECT id FROM managed_rows")).length,
        4,
      );
      return 10;
    });
    assert.equal(result, 10);
    assert.equal(
      (await client.rawQuery("SELECT label FROM managed_rows WHERE id=10"))[0]
        .label,
      "updated",
    );
    assert.equal(
      String((await client.rawQuery(identity(dialect)))[0].id),
      initialId,
    );
    await client.withTransaction(async (tx) => {
      await assert.rejects(
        old.rawCommand("DELETE FROM managed_rows"),
        /finished/,
      );
      await tx.executeQuery({
        text: dialect === "mysql" ? "SELECT ? AS n" : "SELECT $1::integer AS n",
        values: [1],
      });
    });
    const error = new Error("callback failed");
    await assert.rejects(
      client.withTransaction(async (tx) => {
        await insertRow(tx, 11, "rollback");
        throw error;
      }),
      (e) => e === error,
    );
    assert.deepEqual(
      await client.rawQuery("SELECT id FROM managed_rows WHERE id=11"),
      [],
    );
    await assert.rejects(
      client.withTransaction(async (tx) => {
        await insertRow(tx, 12, "must rollback");
        await insertRow(tx, 10, "duplicate").catch(() => {});
        return "swallowed";
      }),
    );
    assert.deepEqual(
      await client.rawQuery("SELECT id FROM managed_rows WHERE id=12"),
      [],
    );
    if (dialect === "mysql") {
      const query = { text: "SELECT ? AS n /* managed-cache */", values: [42] };
      await client.withTransaction(async (tx) => {
        await tx.executeQuery(query);
      });
      const before = (
        await client.rawQuery("SHOW SESSION STATUS LIKE 'Com_stmt_prepare'")
      )[0].Value;
      await client.withTransaction(async (tx) => {
        await tx.executeQuery(query);
      });
      assert.equal(
        (
          await client.rawQuery("SHOW SESSION STATUS LIKE 'Com_stmt_prepare'")
        )[0].Value,
        before,
      );
    }
    const baseline = await client.rawQuery(state(dialect));
    let changedId = "";
    const options: TransactionOptions & { connection: "reuse" | "discard" } = {
      connection: "discard",
    };
    const committed = client.withTransaction(async (tx) => {
      changedId = String((await tx.rawQuery(identity(dialect)))[0].id);
      await changeSession(tx, dialect);
      await insertRow(tx, 13, "saved before discard");
      return 13;
    }, options);
    options.connection = "reuse"; // Options must be captured before acquisition waits.
    assert.equal(await committed, 13);
    assert.notEqual(
      String((await client.rawQuery(identity(dialect)))[0].id),
      changedId,
    );
    assert.deepEqual(await client.rawQuery(state(dialect)), baseline);
    await assert.rejects(client.rawQuery("SELECT * FROM managed_temp"));
    assert.equal(
      (await client.rawQuery("SELECT id FROM managed_rows WHERE id=13"))[0].id,
      13,
    );
    await assert.rejects(
      client.withTransaction(
        async (tx) => {
          changedId = String((await tx.rawQuery(identity(dialect)))[0].id);
          await changeSession(tx, dialect);
          await insertRow(tx, 14, "discarded rollback");
          throw error;
        },
        { connection: "discard" },
      ),
      (e) => e === error,
    );
    assert.notEqual(
      String((await client.rawQuery(identity(dialect)))[0].id),
      changedId,
    );
    assert.deepEqual(await client.rawQuery(state(dialect)), baseline);
    assert.deepEqual(
      await client.rawQuery("SELECT id FROM managed_rows WHERE id=14"),
      [],
    );
    await assert.rejects(client.rawQuery("SELECT * FROM managed_temp"));
    const ids = new Set<string>();
    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        client.withTransaction(async (tx) => {
          ids.add(String((await tx.rawQuery(identity(dialect)))[0].id));
          await insertRow(tx, 100 + i, "concurrent");
        }),
      ),
    );
    assert.equal(ids.size, 1);
    assert.equal(
      (await client.rawQuery("SELECT id FROM managed_rows WHERE id>=100"))
        .length,
      12,
    );
    if (dialect === "mysql") {
      let calls = 0;
      await assert.rejects(
        client.withTransaction(async (tx) => {
          calls++;
          const id = String((await tx.rawQuery(identity(dialect)))[0].id);
          assert.match(id, /^\d+$/);
          await tx.rawCommand(
            "INSERT INTO managed_rows VALUES (50,'lost before commit')",
          );
          await admin.rawCommand(`KILL CONNECTION ${id}`);
        }),
        (e) => e instanceof TransactionCommitError,
      );
      assert.equal(calls, 1);
      assert.deepEqual(
        await client.rawQuery("SELECT id FROM managed_rows WHERE id=50"),
        [],
      );
    }
  });
}

export async function verifyManagedDeadlock(dialect: Dialect) {
  await withDatabase(dialect, 2, async (client) => {
    let ready = 0;
    let start!: () => void;
    const barrier = new Promise<void>((resolve) => {
      start = resolve;
    });
    const outcomes = await Promise.allSettled(
      [0, 1].map((i) =>
        client.withTransaction(
          async (tx) => {
            await tx.rawCommand(
              dialect === "mysql"
                ? "SET SESSION innodb_lock_wait_timeout = 5"
                : "SET LOCAL lock_timeout = '5s'",
            );
            await tx.rawCommand(
              `UPDATE managed_rows SET label='worker-${i}' WHERE id=${i + 1}`,
            );
            ready++;
            if (ready === 2) start();
            await barrier;
            await Promise.all([
              tx.rawCommand(
                `UPDATE managed_rows SET label='worker-${i}' WHERE id=${2 - i}`,
              ),
              tx.rawCommand(
                `UPDATE managed_rows SET label='worker-${i}' WHERE id=3`,
              ),
            ]);
            return i;
          },
          { connection: "discard" },
        ),
      ),
    );
    const winners = outcomes.filter((r) => r.status === "fulfilled");
    const losers = outcomes.filter((r) => r.status === "rejected");
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    const loser = losers[0];
    assert.equal(loser.status, "rejected");
    assert.equal(
      loser.reason.code,
      dialect === "mysql" ? "ER_LOCK_DEADLOCK" : "40P01",
    );
    const winner = winners[0];
    assert.equal(winner.status, "fulfilled");
    const rows = await client.rawQuery(
      "SELECT label FROM managed_rows ORDER BY id",
    );
    assert.deepEqual(
      rows.map((r) => r.label),
      Array(3).fill(`worker-${winner.value}`),
    );
    await client.withTransaction(async (tx) => {
      await tx.rawCommand(
        "UPDATE managed_rows SET label='recovered' WHERE id=1",
      );
    });
  });
}

export async function verifyManagedLockTimeout(dialect: Dialect) {
  await withDatabase(dialect, 2, async (client) => {
    const holder = await client.transaction({ connection: "discard" });
    try {
      await holder.rawCommand(
        "UPDATE managed_rows SET label='held' WHERE id=1",
      );
      let sqlError: unknown;
      await assert.rejects(
        client.withTransaction(
          async (tx) => {
            await tx.rawCommand(
              dialect === "mysql"
                ? "SET SESSION innodb_lock_wait_timeout = 1"
                : "SET LOCAL lock_timeout = '100ms'",
            );
            await tx.rawCommand(
              "UPDATE managed_rows SET label='must rollback' WHERE id=2",
            );
            try {
              await tx.rawCommand(
                "UPDATE managed_rows SET label='blocked' WHERE id=1",
              );
            } catch (error) {
              sqlError = error;
            }
            await assert.rejects(
              tx.rawCommand(
                "UPDATE managed_rows SET label='must not execute' WHERE id=3",
              ),
              (e) => e === sqlError,
            );
          },
          { connection: "discard" },
        ),
        (e) =>
          e === sqlError &&
          (e as { code: string }).code ===
            (dialect === "mysql" ? "ER_LOCK_WAIT_TIMEOUT" : "55P03"),
      );
      assert.deepEqual(
        (
          await client.rawQuery(
            "SELECT label FROM managed_rows WHERE id IN (2,3) ORDER BY id",
          )
        ).map((r) => r.label),
        ["seed", "seed"],
      );
    } finally {
      await holder.rollback();
    }
    await client.withTransaction(async (tx) => {
      await tx.rawCommand(
        "UPDATE managed_rows SET label='recovered' WHERE id=1",
      );
    });
    assert.equal(
      (await client.rawQuery("SELECT label FROM managed_rows WHERE id=1"))[0]
        .label,
      "recovered",
    );
  });
}

/** Delay only the acknowledgement after a real commit, as on a lost network response. */
export async function verifyManagedCancellation(dialect: Dialect) {
  await withDatabase(dialect, 1, async (client) => {
    const holder = await client.transaction();
    let calls = 0;
    try {
      await assert.rejects(
        client.withTransaction(
          async () => {
            calls++;
          },
          { acquireTimeoutMs: 40 },
        ),
        {
          name: "TransactionInterruptedError",
          phase: "acquire",
          outcome: "notStarted",
          kind: "timeout",
        },
      );
    } finally {
      await holder.rollback();
    }
    assert.equal(calls, 0);
    const abort = new AbortController();
    await assert.rejects(
      client.withTransaction(
        async (tx) => {
          await tx.rawCommand(
            "INSERT INTO managed_rows VALUES (70,'interrupted')",
          );
          const pause = tx.rawQuery(
            dialect === "mysql"
              ? "SELECT SLEEP(0.15)"
              : "SELECT pg_sleep(0.15)",
          );
          const queued = tx.rawCommand(
            "INSERT INTO managed_rows VALUES (71,'queued')",
          );
          const timer = setTimeout(() => abort.abort(), 30);
          try {
            await Promise.all([pause, queued]);
          } finally {
            clearTimeout(timer);
          }
        },
        { signal: abort.signal },
      ),
      {
        name: "TransactionInterruptedError",
        phase: "execute",
        outcome: "rolledBack",
        kind: "cancelled",
      },
    );
    assert.deepEqual(
      await client.rawQuery("SELECT id FROM managed_rows WHERE id IN (70,71)"),
      [],
    );

    const stalled = new AbortController();
    let session: string | undefined;
    await assert.rejects(
      client.withTransaction(
        async (tx) => {
          session = String((await tx.rawQuery(identity(dialect)))[0].id);
          await tx.rawCommand(
            "INSERT INTO managed_rows VALUES (72,'discarded')",
          );
          const timer = setTimeout(() => stalled.abort(), 30);
          try {
            await tx.rawQuery(
              dialect === "mysql"
                ? "SELECT SLEEP(1.8)"
                : "SELECT pg_sleep(1.8)",
            );
          } finally {
            clearTimeout(timer);
          }
        },
        { signal: stalled.signal },
      ),
      {
        name: "TransactionInterruptedError",
        phase: "execute",
        outcome: "unknown",
      },
    );
    assert.notEqual(
      String((await client.rawQuery(identity(dialect)))[0].id),
      session,
    );
    assert.deepEqual(
      await client.rawQuery("SELECT id FROM managed_rows WHERE id=72"),
      [],
    );

    const disconnect = new AbortController();
    const begin = client.transaction.bind(client);
    let acknowledge!: () => void;
    const ack = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    client.transaction = async (options) => {
      const tx = await begin(options);
      const commit = tx.commit.bind(tx);
      tx.commit = async () => {
        await commit();
        disconnect.abort();
        await ack;
      };
      return tx;
    };
    try {
      await assert.rejects(
        client.withTransaction(
          async (tx) => {
            await tx.rawCommand(
              "INSERT INTO managed_rows VALUES (73,'committed')",
            );
          },
          { signal: disconnect.signal },
        ),
        {
          name: "TransactionInterruptedError",
          phase: "commit",
          outcome: "unknown",
        },
      );
    } finally {
      acknowledge();
      client.transaction = begin;
    }
    assert.equal(
      (await client.rawQuery("SELECT label FROM managed_rows WHERE id=73"))[0]
        .label,
      "committed",
    );
  });
}
