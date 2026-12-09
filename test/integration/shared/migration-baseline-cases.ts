import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DBClient } from "@kataori/db";

export async function verifyBaseline(
  client: DBClient,
  scratch: string,
  database: string,
  cli: (args: string[], fails?: boolean) => string,
) {
  const config = path.join(scratch, "adopt.config.ts");
  const legacy = client.dialect === "mysql" ? "__migrate__" : "old_migrations";
  const q = client.sql.escapeId(legacy);
  // Use the actual legacy ledger DDL, including its MySQL timestamp default.
  await client.rawCommand(client.sql.migrationTable(legacy));
  await client.rawCommand(
    `INSERT INTO ${q} (name, direction) VALUES ('old_change', 'up')`,
  );
  await client.rawCommand("CREATE TABLE people (id INTEGER PRIMARY KEY)");
  await client.rawCommand("INSERT INTO people (id) VALUES (42)");
  const configure = (imports: string, tables: string) =>
    writeFile(
      config,
      `import base from "./kataori-migration.config.js";
      ${imports}
      export default { ...base, legacyHistoryTable: "${legacy}", tables: ${tables}, outDir: "./adopt-history" };`,
    );
  await configure("", "[]");
  const run = (args: string[], fails = false) =>
    cli([...args, "-c", config], fails);
  const target = "000001_initial";
  assert.match(run(["baseline", target], true), /first migration/);
  run(["dump-schema", "--out", "adopt-schema.ts"]);
  assert.ok(
    !(await readFile(path.join(scratch, "adopt-schema.ts"), "utf8")).includes(
      legacy,
    ),
  );
  const imports =
    'import {table_people} from "./adopt-schema.js"; import {table,column} from "@kataori/db/schema";';
  await configure(imports, "[table_people]");
  run(["generate", "initial"]);
  await configure(
    imports,
    '[table("people", {...table_people.columns, note: column.varchar(16).nullable()}, table_people)]',
  );
  run(["generate", "add_note"]);
  assert.match(run(["baseline", "000002_add_note"], true), /first migration/);
  const exists = () =>
    client.rawQuery(
      "SELECT 1 FROM information_schema.tables WHERE table_name='_kataori_migrations' AND table_schema=" +
        (client.dialect === "mysql" ? "DATABASE()" : "current_schema()"),
    );
  await client.rawCommand("ALTER TABLE people ADD COLUMN unexpected INTEGER");
  assert.match(run(["baseline", target], true), /people.column unexpected/);
  assert.equal((await exists()).length, 0);
  await client.rawCommand("ALTER TABLE people DROP COLUMN unexpected");
  assert.match(
    run(["baseline", target, "--dry-run"]),
    /Would baseline 000001_initial/,
  );
  assert.equal((await exists()).length, 0);
  const artifact = path.join(scratch, "adoption.cjs");
  run(["build", "--out", artifact]);
  const output = execFileSync(
    process.execPath,
    [artifact, "baseline", target],
    {
      cwd: scratch,
      env: { ...process.env, MIGRATION_TEST_DB: database },
      encoding: "utf8",
    },
  );
  assert.match(output, /Baselined 000001_initial/);
  assert.match(run(["baseline", target]), /Already applied/);
  const status = run(["status"]);
  assert.match(status, /applied 000001_initial/);
  assert.match(status, /pending 000002_add_note/);
  assert.match(run(["drift"]), /No schema drift/);
  assert.match(run(["migrate"]), /Applied 000002_add_note/);
  assert.match(run(["baseline", target], true), /empty ledger/);
  assert.match(run(["status", "--check"]), /applied 000002_add_note/);
  assert.match(run(["drift"]), /No schema drift/);
  assert.deepEqual(await client.rawQuery("SELECT id,note FROM people"), [
    { id: 42, note: null },
  ]);
  assert.deepEqual(await client.rawQuery(`SELECT name,direction FROM ${q}`), [
    { name: "old_change", direction: "up" },
  ]);
  await client.rawCommand("DROP TABLE people");
  await client.rawCommand("DROP TABLE _kataori_migrations");
  await client.rawCommand("DROP TABLE " + q);
}
