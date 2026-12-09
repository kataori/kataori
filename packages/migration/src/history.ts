import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { parseSnapshot } from "./snapshot.js";
import type { SchemaSnapshot } from "./types.js";
export type MigrationEntry = {
  name: string;
  sql: string;
  checksum: string;
  snapshot: SchemaSnapshot;
};

const entryName = /^(\d{6})_([a-z0-9][a-z0-9_-]{0,63})$/;

export async function readMigrationHistory(outDir: string) {
  let names: string[];
  try {
    names = await readdir(outDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const entries = names.filter((name) => !name.startsWith(".")).sort();
  let previous: SchemaSnapshot | undefined;
  const result: MigrationEntry[] = [];
  for (const [index, name] of entries.entries()) {
    const match = entryName.exec(name);
    if (!match || Number(match[1]) !== index + 1)
      throw new Error(`Invalid migration history entry or sequence: ${name}`);
    const directory = path.join(outDir, name);
    if (!(await stat(directory)).isDirectory())
      throw new Error(`Migration history entry must be a directory: ${name}`);
    const sql = await readFile(path.join(directory, "migration.sql"), "utf8");
    const json = await readFile(path.join(directory, "snapshot.json"), "utf8");
    const snapshot = parseSnapshot(json);
    result.push({
      name,
      sql,
      snapshot,
      checksum: createHash("sha256")
        .update(JSON.stringify([sql, json]))
        .digest("hex"),
    });
    if (previous && previous.dialect !== snapshot.dialect)
      throw new Error("Migration history contains different dialects");
    previous = snapshot;
  }
  return result;
}
