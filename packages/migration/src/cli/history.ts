import { randomUUID } from "node:crypto";
import {
  type FileHandle,
  mkdir,
  open,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { MigrationConfig } from "../config.js";
import { generateMigration } from "../generateMigration.js";
import { readMigrationHistory } from "../history.js";
import { serializeSnapshot } from "../snapshot.js";
import type { MigrationPlan } from "../types.js";

type ResolvedConfig = MigrationConfig & { outDir: string };

export async function inspectMigration(config: ResolvedConfig) {
  const entries = await readMigrationHistory(config.outDir);
  const history = { count: entries.length, previous: entries.at(-1)?.snapshot };
  return {
    ...history,
    plan: generateMigration({ ...config, previous: history.previous }),
  };
}

export function validateMigrationName(name: string) {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name))
    throw new Error(
      "Migration name must be 1-64 lowercase letters, digits, underscores or hyphens and start with a letter or digit",
    );
}

export async function writeMigration(
  config: ResolvedConfig,
  name: string,
): Promise<{ plan: MigrationPlan; directory?: string }> {
  validateMigrationName(name);
  await mkdir(config.outDir, { recursive: true });
  const lockPath = path.join(config.outDir, ".kataori-migration.lock");
  let lock: FileHandle;
  try {
    lock = await open(lockPath, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(
        `Migration generation is locked: ${lockPath}. If a previous process crashed, ensure no generator is running before removing the lock.`,
      );
    throw error;
  }
  try {
    const { count, plan } = await inspectMigration(config);
    if (!plan.statements.length) return { plan };
    if (count >= 999999)
      throw new Error("Migration history sequence is exhausted");
    const directory = path.join(
      config.outDir,
      `${String(count + 1).padStart(6, "0")}_${name}`,
    );
    const temporary = path.join(config.outDir, `.pending-${randomUUID()}`);
    await mkdir(temporary);
    try {
      await writeFile(path.join(temporary, "migration.sql"), plan.sql, {
        flag: "wx",
      });
      await writeFile(
        path.join(temporary, "snapshot.json"),
        serializeSnapshot(plan.snapshot),
        { flag: "wx" },
      );
      // Publish the SQL and snapshot together; subsequent commands never observe half a migration.
      await rename(temporary, directory);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
    return { plan, directory };
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}
