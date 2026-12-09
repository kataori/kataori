import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readMigrationHistory } from "./history.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "kataori-read-history-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const snapshot = { version: 1, dialect: "postgres", tables: [] };
async function writeEntry(name: string, dialect = "postgres") {
  const directory = path.join(root, name);
  await mkdir(directory);
  await writeFile(path.join(directory, "migration.sql"), "SELECT 1;\n");
  await writeFile(
    path.join(directory, "snapshot.json"),
    JSON.stringify({ ...snapshot, dialect }),
  );
  return directory;
}

test("missing history is empty, but an unreadable path is not silently treated as empty", async () => {
  await expect(
    readMigrationHistory(path.join(root, "missing")),
  ).resolves.toEqual([]);
  const file = path.join(root, "file");
  await writeFile(file, "");
  await expect(readMigrationHistory(file)).rejects.toMatchObject({
    code: "ENOTDIR",
  });
});

test("checksum detects edits to either original SQL or snapshot text, including whitespace", async () => {
  const directory = await writeEntry("000001_init");
  const original = (await readMigrationHistory(root))[0];
  expect(original.checksum).toMatch(/^[0-9a-f]{64}$/);
  await expect(readMigrationHistory(root)).resolves.toEqual([original]);
  await writeFile(path.join(directory, "migration.sql"), "SELECT 2;\n");
  const changedSql = (await readMigrationHistory(root))[0];
  expect(changedSql.checksum).not.toBe(original.checksum);
  await writeFile(path.join(directory, "migration.sql"), original.sql);
  await writeFile(
    path.join(directory, "snapshot.json"),
    JSON.stringify(snapshot, null, 2),
  );
  const changedSnapshot = (await readMigrationHistory(root))[0];
  expect(changedSnapshot.snapshot).toEqual(original.snapshot);
  expect(changedSnapshot.checksum).not.toBe(original.checksum);
});

test("hidden generation files are ignored and entries are returned in sequence order", async () => {
  await writeEntry("000002_next");
  await writeEntry("000001_init");
  await mkdir(path.join(root, ".pending-write"));
  await writeFile(path.join(root, ".kataori-migration.lock"), "");
  expect((await readMigrationHistory(root)).map(({ name }) => name)).toEqual([
    "000001_init",
    "000002_next",
  ]);
});

test("a sequence containing mixed dialects is rejected", async () => {
  await writeEntry("000001_init");
  await writeEntry("000002_next", "mysql");
  await expect(readMigrationHistory(root)).rejects.toThrow(
    "different dialects",
  );
});

test("a correctly named file cannot stand in for a migration directory", async () => {
  await writeFile(path.join(root, "000001_init"), "SELECT 1");
  await expect(readMigrationHistory(root)).rejects.toThrow(
    "must be a directory",
  );
});
