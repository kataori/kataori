import type { SQLTransaction } from "@kataori/db";
import type { MigrationEntry } from "../history.js";

export const historyTable = "_kataori_migrations";
export type MigrationStatus = "running" | "applied" | "failed";
export type AppliedMigration = {
  name: string;
  checksum: string;
  status: MigrationStatus;
};

export async function ensureLedger(session: SQLTransaction) {
  const q = session.sql.escapeId(historyTable);
  await session.rawCommand(
    `CREATE TABLE IF NOT EXISTS ${q} (name VARCHAR(71) PRIMARY KEY, checksum VARCHAR(64) NOT NULL, status VARCHAR(16) NOT NULL)` +
      (session.dialect === "mysql" ? " ENGINE=InnoDB" : ""),
  );
}

export async function readLedger(
  session: SQLTransaction,
  initialize = true,
): Promise<AppliedMigration[]> {
  const q = session.sql.escapeId(historyTable);
  if (!initialize) {
    const exists = await session.rawQuery(
      session.dialect === "postgres"
        ? session.sql
            .format`SELECT 1 FROM pg_catalog.pg_class WHERE relnamespace=current_schema()::regnamespace AND relname=${historyTable}`
        : session.sql
            .format`SELECT 1 FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=${historyTable}`,
    );
    if (!exists.length) return [];
  } else await ensureLedger(session);
  const rows = await session.rawQuery(
    `SELECT name, checksum, status FROM ${q} ORDER BY name`,
  );
  return rows.map((row) => {
    if (
      typeof row.name !== "string" ||
      typeof row.checksum !== "string" ||
      !["running", "applied", "failed"].includes(String(row.status))
    )
      throw new Error("Invalid migration database history");
    return {
      name: row.name,
      checksum: row.checksum,
      status: row.status as MigrationStatus,
    };
  });
}

export function validateLedger(
  entries: readonly MigrationEntry[],
  rows: readonly AppliedMigration[],
) {
  for (const [index, row] of rows.entries()) {
    const entry = entries[index];
    if (!entry || entry.name !== row.name)
      throw new Error(
        `Migration history differs from database at ${row.name}; restore the original files`,
      );
    if (entry.checksum !== row.checksum)
      throw new Error(
        `Migration checksum mismatch: ${row.name}; restore the original SQL and snapshot`,
      );
    if (row.status !== "applied" && index !== rows.length - 1)
      throw new Error(
        `Incomplete migration before later applied history: ${row.name}`,
      );
  }
}

export async function recordMigration(
  session: SQLTransaction,
  entry: MigrationEntry,
  status: "running" | "applied",
) {
  await session.rawCommand(
    `INSERT INTO ${session.sql.escapeId(historyTable)} (name, checksum, status)` +
      session.sql.format` VALUES (${entry.name}, ${entry.checksum}, ${status})`,
  );
}

export async function setStatus(
  session: SQLTransaction,
  name: string,
  status: MigrationStatus,
) {
  await session.rawCommand(
    `UPDATE ${session.sql.escapeId(historyTable)}` +
      session.sql.format` SET status = ${status} WHERE name = ${name}`,
  );
}
