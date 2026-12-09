import type { DBClient, SQLTransaction } from "@kataori/db";
import type { MigrationConfig } from "../config.js";
import { type MigrationEntry, readMigrationHistory } from "../history.js";
import { schemaDifferences } from "./drift.js";
import {
  ensureLedger,
  historyTable,
  readLedger,
  recordMigration,
  setStatus,
  validateLedger,
} from "./ledger.js";
import { acquireMigrationLock, withSession } from "./session.js";
import { splitSql } from "./splitSql.js";

export type DatabaseAction =
  | { command: "seed"; name?: string; list?: boolean }
  | { command: "baseline"; name: string; dryRun?: boolean }
  | { command: "migrate" }
  | { command: "drift" }
  | { command: "status"; check?: boolean }
  | { command: "resolve"; name: string; resolution: "applied" | "rolled-back" };

async function apply(
  session: SQLTransaction,
  entry: MigrationEntry,
  statements: readonly string[],
) {
  // Durable before starting: a lost process/connection must never cause an automatic replay.
  await recordMigration(session, entry, "running");
  const postgres = session.dialect === "postgres";
  let committing = false;
  try {
    if (postgres) await session.rawCommand("BEGIN");
    for (const statement of statements) await session.rawCommand(statement);
    await setStatus(session, entry.name, "applied");
    if (postgres) {
      committing = true;
      await session.rawCommand("COMMIT");
    }
  } catch (error) {
    const errors: unknown[] = [error];
    if (!committing) {
      try {
        if (postgres) await session.rawCommand("ROLLBACK");
        await setStatus(session, entry.name, "failed");
      } catch (cleanupError) {
        errors.push(cleanupError);
      }
    }
    throw new AggregateError(
      errors,
      `Migration ${entry.name} failed${committing ? " during commit; the outcome is unknown" : ""}. Inspect the database and use status/resolve before retrying. ${error instanceof Error ? error.message : ""}`,
      { cause: error },
    );
  }
}

export async function runDatabaseCommand(
  config: MigrationConfig & { outDir: string },
  action: DatabaseAction,
): Promise<string[]> {
  return runMigrations(
    config,
    action.command === "seed" ? [] : await readMigrationHistory(config.outDir),
    action,
  );
}

export async function runMigrations(
  config: Pick<
    MigrationConfig,
    "dialect" | "connect" | "seeds" | "legacyHistoryTable"
  >,
  entries: readonly MigrationEntry[],
  action: DatabaseAction,
): Promise<string[]> {
  if (action.command === "seed") {
    const seeds = config.seeds ?? [];
    if (action.list && action.name !== undefined)
      throw new Error("Choose a seed name or --list");
    if (action.list) return seeds.map((seed) => seed.name);
    const selected =
      action.name === undefined
        ? seeds
        : seeds.filter((seed) => seed.name === action.name);
    if (!selected.length) {
      if (action.name !== undefined)
        throw new Error("Unknown seed: " + action.name);
      return ["No seeds configured."];
    }
    return withMigrationClient(config, (client) =>
      client.withTransaction(
        async (tx) => {
          await acquireMigrationLock(tx, client.dialect);
          for (const seed of selected) {
            try {
              await seed.run(tx);
            } catch (cause) {
              throw new Error(
                "Seed " +
                  seed.name +
                  " failed: " +
                  (cause instanceof Error ? cause.message : String(cause)),
                { cause },
              );
            }
          }
          return selected.map((seed) => "Seeded " + seed.name);
        },
        { connection: "discard" },
      ),
    );
  }
  const legacyName = config.legacyHistoryTable?.toLowerCase();
  // Validate all input before opening a connection or applying the first migration.
  const statements = entries.map((entry) => {
    if (entry.snapshot.dialect !== config.dialect)
      throw new Error("Migration history and config use different dialects");
    if (
      entry.snapshot.tables.some(
        (table) => table.name.toLowerCase() === historyTable,
      )
    )
      throw new Error(`${historyTable} is reserved for migration history`);
    if (
      legacyName &&
      entry.snapshot.tables.some((t) => t.name.toLowerCase() === legacyName)
    )
      throw new Error(
        "legacyHistoryTable conflicts with a table in the migration history",
      );
    if (/\b_kataori_migrations\b/i.test(entry.sql))
      throw new Error(
        `${historyTable} is reserved and must not be referenced in migration SQL`,
      );
    const parsed = splitSql(entry.sql, config.dialect);
    if (!parsed.length) throw new Error(`Empty migration SQL: ${entry.name}`);
    return parsed;
  });
  if (action.command === "baseline") {
    if (
      !entries[0] ||
      entries[0].name !== action.name ||
      !entries[0].snapshot.tables.length
    )
      throw new Error(
        "Baseline must name the first migration with a non-empty initial schema",
      );
    // Catalog checks cannot establish that a data migration has already run.
    if (
      statements[0].some(
        (sql) =>
          !/^(?:CREATE\s+(?:TABLE|TYPE|(?:UNIQUE\s+)?INDEX)\s|ALTER\s+TABLE\s+\S+\s+ADD\s+CONSTRAINT\s)/i.test(
            sql,
          ),
      )
    )
      throw new Error(
        "Baseline requires an initial schema-only migration; review any custom SQL separately",
      );
  }
  return withMigrationClient(config, (client) =>
    withSession(client, async (session) => {
      const rows = await readLedger(
        session,
        action.command !== "drift" && action.command !== "baseline",
      );
      validateLedger(entries, rows);
      if (action.command === "baseline") {
        const entry = entries[0];
        if (rows.length > 1 || (rows[0] && rows[0].status !== "applied"))
          throw new Error(
            "Baseline requires an empty ledger or only the same applied initial migration",
          );
        const differences = await schemaDifferences(
          session,
          entry.snapshot,
          config.legacyHistoryTable,
        );
        if (differences.length)
          throw new Error(
            [
              "Cannot baseline " + entry.name + ": schema differs",
              ...differences,
            ].join("\n"),
          );
        if (rows.length)
          return ["Already applied " + entry.name + ". Schema matches."];
        if (action.dryRun)
          return ["Schema matches. Would baseline " + entry.name + "."];
        await ensureLedger(session);
        // A single autocommitted row makes retries after a lost response unambiguous.
        await recordMigration(session, entry, "applied");
        return ["Baselined " + entry.name + ". No migration SQL was executed."];
      }
      if (action.command === "drift") {
        const applied = rows.filter((row) => row.status === "applied").length;
        const baseline = entries[applied - 1];
        const label = baseline?.name ?? "empty schema (no applied migrations)";
        const differences = await schemaDifferences(
          session,
          baseline?.snapshot ?? {
            version: 1,
            dialect: config.dialect,
            tables: [],
          },
          config.legacyHistoryTable,
        );
        const incomplete = rows.find((row) => row.status !== "applied");
        if (incomplete)
          differences.push(
            "Migration " +
              incomplete.name +
              " is " +
              incomplete.status +
              "; inspect its effects before resolving.",
          );
        if (differences.length)
          throw new Error(
            ["Schema drift check against " + label + ":", ...differences].join(
              "\n",
            ),
          );
        return ["No schema drift against " + label + "."];
      }
      if (action.command === "status") {
        if (action.check) {
          const index = entries.findIndex(
            (_, i) => rows[i]?.status !== "applied",
          );
          if (index >= 0)
            throw new Error(
              `Migration ${entries[index].name} is ${rows[index]?.status ?? "pending"}`,
            );
        }
        return entries.length
          ? entries.map(
              (entry, index) =>
                `${rows[index]?.status ?? "pending"} ${entry.name}`,
            )
          : ["No migrations."];
      }
      if (action.command === "resolve") {
        const last = rows.at(-1);
        if (!last || last.name !== action.name || last.status === "applied")
          throw new Error(
            "Only the last running or failed migration can be resolved",
          );
        if (action.resolution === "applied")
          await setStatus(session, last.name, "applied");
        else
          await session.rawCommand(
            `DELETE FROM ${session.sql.escapeId(historyTable)}` +
              session.sql.format` WHERE name = ${last.name}`,
          );
        return [
          `Resolved ${last.name} as ${action.resolution}. No migration SQL was executed.`,
        ];
      }
      const incomplete = rows.find((row) => row.status !== "applied");
      if (incomplete)
        throw new Error(
          `Migration ${incomplete.name} is ${incomplete.status}. Inspect the database and use resolve before retrying.`,
        );
      const messages: string[] = [];
      for (let index = rows.length; index < entries.length; index++) {
        await apply(session, entries[index], statements[index]);
        messages.push(`Applied ${entries[index].name}`);
      }
      return messages.length ? messages : ["No pending migrations."];
    }),
  );
}

export async function withMigrationClient<T>(
  config: Pick<MigrationConfig, "dialect" | "connect">,
  run: (client: DBClient) => Promise<T>,
): Promise<T> {
  if (!config.connect)
    throw new Error(
      "Configure connect: () => new MysqlClient(...) or new PostgresClient(...) before running database commands",
    );
  const client: DBClient = await config.connect();
  const errors: unknown[] = [];
  let result!: T;
  try {
    if (client.dialect !== config.dialect)
      throw new Error("Migration client and config use different dialects");
    result = await run(client);
  } catch (error) {
    errors.push(error);
  }
  try {
    await client.release();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length)
    throw new AggregateError(
      errors,
      "Migration command and client cleanup failed",
      { cause: errors[0] },
    );
  return result;
}
