import fs, { rename } from "node:fs/promises";
import { vi } from "vitest";

vi.mock(import("node:fs/promises"), async (load) => {
  const original = await load();
  return { ...original, rename: vi.fn(original.rename) };
});

import { tmpdir } from "node:os";
import path from "node:path";
import { column, table } from "@kataori/db/schema";
import { inspectMigration, writeMigration } from "./history.js";

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), "kataori-migration-history-"));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});
const users = (length = 40) =>
  table(
    "users",
    { id: column.uuidv7(), name: column.varchar(length) },
    { primaryKey: ["id"] },
  );
function config(tables = [users()]) {
  return {
    dialect: "postgres" as const,
    tables,
    outDir: path.join(root, "migrations"),
  };
}

test("inspection is read-only; generation stores ordered pairs and skips identical schemas", async () => {
  const initial = config();
  expect((await inspectMigration(initial)).plan.sql).toContain("CREATE TABLE");
  await expect(fs.stat(initial.outDir)).rejects.toMatchObject({
    code: "ENOENT",
  });
  const first = await writeMigration(initial, "init");
  expect(path.basename(first.directory!)).toBe("000001_init");
  expect(
    await fs.readFile(path.join(first.directory!, "migration.sql"), "utf8"),
  ).toBe(first.plan.sql);
  const unchanged = await writeMigration(initial, "unchanged");
  expect(unchanged.directory).toBeUndefined();
  expect(await fs.readdir(initial.outDir)).toEqual(["000001_init"]);
  const next = await writeMigration(config([users(80)]), "widen_name");
  expect(path.basename(next.directory!)).toBe("000002_widen_name");
  expect(next.plan.sql).toContain('ALTER COLUMN "name" TYPE VARCHAR(80)');
  expect(next.plan.destructive).toBe(true);
  expect((await inspectMigration(config([users(80)]))).plan.sql).toBe("");
  expect((await writeMigration(config([]), "drop_users")).plan.sql).toContain(
    "DROP TABLE",
  );
});

test("invalid names and dialect mismatches cannot append history", async () => {
  await expect(writeMigration(config(), "../outside")).rejects.toThrow(
    "Migration name",
  );
  expect(await fs.readdir(root)).toEqual([]);
  await writeMigration(config(), "init");
  await expect(
    writeMigration({ ...config(), dialect: "mysql" }, "wrong_dialect"),
  ).rejects.toThrow("different dialects");
  expect(await fs.readdir(config().outDir)).toEqual(["000001_init"]);
});

test("an existing generation lock is respected and preserved", async () => {
  await fs.mkdir(config().outDir);
  const lock = path.join(config().outDir, ".kataori-migration.lock");
  await fs.writeFile(lock, "other process");
  await expect(writeMigration(config(), "init")).rejects.toThrow("locked");
  expect(await fs.readFile(lock, "utf8")).toBe("other process");
});

test("publication errors remove temporary output and release the lock", async () => {
  vi.mocked(rename).mockRejectedValueOnce(new Error("publication failed"));
  await expect(writeMigration(config(), "init")).rejects.toThrow(
    "publication failed",
  );
  expect(await fs.readdir(config().outDir)).toEqual([]);
  expect((await writeMigration(config(), "retry")).directory).toMatch(
    /000001_retry$/,
  );
});

test.each(["snapshot.json", "migration.sql"])(
  "missing %s fails instead of resetting the history",
  async (file) => {
    const first = await writeMigration(config(), "init");
    await fs.unlink(path.join(first.directory!, file));
    await expect(
      writeMigration(config([users(80)]), "next"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readdir(config().outDir)).toEqual(["000001_init"]);
  },
);

test("malformed snapshots and gaps in sequence are rejected", async () => {
  const first = await writeMigration(config(), "init");
  await fs.writeFile(path.join(first.directory!, "snapshot.json"), "{}");
  await expect(inspectMigration(config())).rejects.toThrow();
  await fs.rename(first.directory!, path.join(config().outDir, "000002_gap"));
  await expect(inspectMigration(config())).rejects.toThrow("sequence");
});
