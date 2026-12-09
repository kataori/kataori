import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MysqlClient } from "@kataori/db/mysql";
import { PostgresClient } from "@kataori/db/postgres";
import { column, table } from "@kataori/db/schema";
import {
  createSqlRecorder,
  createTestFactory,
  withTestTransaction,
} from "@kataori/entity/testing";
import { writeMigration } from "../../../packages/migration/src/cli/history.js";
import { readMigrationHistory } from "../../../packages/migration/src/history.js";

import { verifyBaseline } from "./migration-baseline-cases.js";
import { verifyForeignKeys } from "./migration-foreign-key-cases.js";

export async function verifyMigrationApply(dialect: "mysql" | "postgres") {
  const database = `kataori_apply_${randomUUID().replaceAll("-", "")}`;
  const scratch = await mkdtemp(path.join(tmpdir(), "kataori-apply-"));
  const deploy = await mkdtemp(path.join(tmpdir(), "kataori-bundle-deploy-"));
  const settings =
    dialect === "mysql"
      ? {
          host: process.env.TEST_DB_HOST ?? "127.0.0.1",
          port: Number(process.env.TEST_DB_PORT ?? 3308),
          user: process.env.TEST_DB_USER ?? "root",
          password: process.env.TEST_DB_PASSWORD ?? "",
        }
      : {
          host: process.env.TEST_PG_HOST ?? "127.0.0.1",
          port: Number(process.env.TEST_PG_PORT ?? 5432),
          user: process.env.TEST_PG_USER ?? "postgres",
          password: process.env.TEST_PG_PASSWORD ?? "",
        };
  const admin =
    dialect === "mysql"
      ? new MysqlClient(settings)
      : new PostgresClient({ ...settings, database: "postgres" });
  const recorder = createSqlRecorder();
  const client =
    dialect === "mysql"
      ? new MysqlClient({ ...settings, database }, recorder.logger)
      : new PostgresClient({ ...settings, database }, recorder.logger);
  let created = false;
  try {
    await admin.rawCommand(`CREATE DATABASE ${admin.sql.escapeId(database)}`);
    created = true;
    await verifyForeignKeys(client, dialect, recorder);
    await symlink(
      path.join(process.cwd(), "node_modules"),
      path.join(scratch, "node_modules"),
    );
    const connect =
      dialect === "mysql"
        ? `new MysqlPoolClient({host:process.env.TEST_DB_HOST ?? "127.0.0.1",port:Number(process.env.TEST_DB_PORT ?? 3308),user:process.env.TEST_DB_USER ?? "root",password:process.env.TEST_DB_PASSWORD ?? "",database:process.env.MIGRATION_TEST_DB,connectionLimit:1})`
        : `new PostgresClient({host:process.env.TEST_PG_HOST ?? "127.0.0.1",port:Number(process.env.TEST_PG_PORT ?? 5432),user:process.env.TEST_PG_USER ?? "postgres",password:process.env.TEST_PG_PASSWORD ?? "",database:process.env.MIGRATION_TEST_DB,max:1})`;
    await writeFile(
      path.join(scratch, "kataori-migration.config.ts"),
      `import {${dialect === "mysql" ? "MysqlPoolClient" : "PostgresClient"}} from "@kataori/db/${dialect}";
      import { column, table } from "@kataori/db/schema";
      import { createTestFactory } from "@kataori/migration/testing";

      const records = table("records", { id: column.integer() });

      export default {
        dialect: "${dialect}",
        tables: [],
        connect: () => ${connect},
        seeds: [
          {
            name: "demo",
            async run(tx) {
              await createTestFactory(records).insert(tx, { id: 1234 });
            },
          },
          {
            name: "verify",
            async run(tx) {
              const rows = await tx.rawQuery("SELECT id FROM records WHERE id=1234");
              if (!rows.length) throw new Error("demo missing");
              if (process.env.FAIL_TEST_SEED) throw new Error("intentional");
            },
          },
        ],
      };`,
    );
    const cli = path.join(
      process.cwd(),
      "packages/migration/dist/cli/index.mjs",
    );
    const run = (
      args: string[],
      fails = false,
      extraEnv: Record<string, string> = {},
    ) => {
      try {
        const result = execFileSync(process.execPath, [cli, ...args], {
          cwd: scratch,
          env: { ...process.env, MIGRATION_TEST_DB: database, ...extraEnv },
          encoding: "utf8",
          stdio: "pipe",
          timeout: 15000,
        });
        assert.equal(fails, false, `${args}: unexpectedly succeeded`);
        return result;
      } catch (error) {
        if (!fails) throw error;
        const e = error as { status: number; stdout: string; stderr: string };
        assert.equal(e.status, 1);
        return `${e.stdout}${e.stderr}`;
      }
    };
    await verifyBaseline(client, scratch, database, run);
    const q = (value: string) => client.sql.escapeId(value);
    const first = table(
      "records",
      {
        id: column.integer(),
        value: column.varchar(30).default("semi; it's fine"),
        active: column.boolean().nullable(),
      },
      { primaryKey: ["id"] },
    );
    const config = {
      dialect,
      tables: [first],
      outDir: path.join(scratch, "migrations"),
    };
    const initial = await writeMigration(config, "init");
    assert.match(run(["drift"]), /No schema drift against empty schema/);
    assert.equal(
      (
        await client.rawQuery(
          "SELECT table_name FROM information_schema.tables WHERE table_name='_kataori_migrations' AND table_schema=" +
            (dialect === "mysql" ? "DATABASE()" : "current_schema()"),
        )
      ).length,
      0,
    );
    assert.match(run(["status"]), /pending 000001_init/);
    assert.match(run(["status", "--check"], true), /000001_init is pending/);
    assert.match(run(["migrate"]), /Applied 000001_init/);
    assert.equal(run(["seed", "--list"]).trim(), "demo\nverify");
    assert.match(run(["seed", "absent"], true), /Unknown seed/);
    assert.match(
      run(["seed"], true, { FAIL_TEST_SEED: "1" }),
      /Seed verify failed: intentional/,
    );
    assert.equal((await client.rawQuery("SELECT id FROM records")).length, 0);
    assert.equal(run(["seed"]).trim(), "Seeded demo\nSeeded verify");
    assert.match(run(["seed", "verify"]), /Seeded verify/);
    await client.rawCommand("DELETE FROM records WHERE id=1234");
    const fixture = createTestFactory(first);
    const verifyFixture = async () =>
      withTestTransaction(client, async (tx) => {
        await fixture.insert(tx, { id: 42 });
        return (await tx.rawQuery("SELECT value FROM records WHERE id=42"))[0]
          .value;
      });
    assert.equal(await verifyFixture(), "semi; it's fine");
    assert.equal(await verifyFixture(), "semi; it's fine");
    const columns = await client.rawQuery(
      "SELECT column_name AS name FROM information_schema.columns WHERE table_name='records' AND table_schema=" +
        (dialect === "mysql" ? "DATABASE()" : "current_schema()") +
        " ORDER BY ordinal_position",
    );
    assert.deepEqual(
      columns.map((column) => column.name),
      ["id", "value", "active"],
    );
    assert.match(run(["migrate"]), /No pending/);
    assert.match(run(["status", "--check"]), /applied 000001_init/);
    await client.rawCommand(`INSERT INTO ${q("records")} (id) VALUES (1)`);
    assert.equal(
      (await client.rawQuery(`SELECT value FROM ${q("records")}`))[0].value,
      "semi; it's fine",
    );
    const second = table(
      "records",
      { ...first.columns, extra: column.integer().nullable() },
      {
        primaryKey: ["id"],
        indexes: { records_extra: { columns: ["extra"] } },
      },
    );
    const next = await writeMigration({ ...config, tables: [second] }, "extra");
    assert.match(run(["drift"]), /No schema drift against 000001_init/);
    assert.match(run(["migrate"]), /Applied 000002_extra/);
    await client.rawCommand(
      dialect === "mysql"
        ? "DROP INDEX records_extra ON records"
        : "DROP INDEX records_extra",
    );
    await client.rawCommand("ALTER TABLE records DROP COLUMN extra");
    await client.rawCommand(
      dialect === "mysql"
        ? "ALTER TABLE records MODIFY COLUMN value VARCHAR(65) NOT NULL"
        : "ALTER TABLE records ALTER COLUMN value TYPE VARCHAR(65)",
    );
    await client.rawCommand("CREATE INDEX unexpected_idx ON records(value)");
    await client.rawCommand("CREATE TABLE unexpected_table (n INTEGER)");
    const diff = run(["drift"], true);
    assert.match(
      diff,
      /records.index records_extra: expected BTREE \(extra\), actual <absent>/,
    );
    assert.match(
      diff,
      /records.column extra: expected INTEGER NULL, actual <absent>/,
    );
    assert.match(
      diff,
      /records.column value: expected VARCHAR\(30\).*actual VARCHAR\(65\)/,
    );
    assert.match(
      diff,
      /records.index unexpected_idx: expected <absent>, actual BTREE \(value\)/,
    );
    assert.match(
      diff,
      /table unexpected_table: expected <absent>, actual present/,
    );
    await client.rawCommand("DROP TABLE unexpected_table");
    await client.rawCommand(
      dialect === "mysql"
        ? "DROP INDEX unexpected_idx ON records"
        : "DROP INDEX unexpected_idx",
    );
    await client.rawCommand(
      dialect === "mysql"
        ? "ALTER TABLE records MODIFY COLUMN value VARCHAR(30) NOT NULL DEFAULT 'semi; it''s fine'"
        : "ALTER TABLE records ALTER COLUMN value TYPE VARCHAR(30)",
    );
    await client.rawCommand(
      "ALTER TABLE records ADD COLUMN extra INTEGER NULL",
    );
    await client.rawCommand("CREATE INDEX records_extra ON records(extra)");
    assert.match(run(["drift"]), /No schema drift against 000002_extra/);
    const firstSqlPath = path.join(initial.directory!, "migration.sql");
    const original = await readFile(firstSqlPath, "utf8");
    await writeFile(firstSqlPath, original + "\n-- edited\n");
    assert.match(run(["migrate"], true), /checksum mismatch/);
    assert.match(run(["baseline", "000001_init"], true), /checksum mismatch/);
    await writeFile(firstSqlPath, original);
    // Reserved session lock must block a CLI using a pool of size one.
    const locked = await client.transaction();
    const key =
      dialect === "mysql"
        ? "CONCAT('kataori:migration:', LEFT(SHA2(DATABASE(), 256), 46))"
        : "hashtext('kataori:migration'), hashtext(current_database())";
    await locked.rawQuery(
      `SELECT ${dialect === "mysql" ? `GET_LOCK(${key},0)` : `pg_try_advisory_lock(${key})`} AS acquired`,
    );
    try {
      assert.match(run(["migrate"], true), /migration lock/);
      assert.match(run(["seed", "demo"], true), /migration lock/);
      assert.match(
        run(["baseline", "000001_init", "--dry-run"], true),
        /migration lock/,
      );
    } finally {
      await locked.discard();
    }
    assert.match(run(["status"]), /applied 000002_extra/);
    // Fail after an ordinary DDL statement to distinguish PG rollback from MySQL partial application.
    const thirdTable = table(
      "records",
      { ...second.columns, after_failure: column.integer().nullable() },
      { primaryKey: ["id"], indexes: second.indexes },
    );
    const third = await writeMigration(
      { ...config, tables: [thirdTable] },
      "failure",
    );
    const thirdPath = path.join(third.directory!, "migration.sql");
    const thirdSql = await readFile(thirdPath, "utf8");
    await writeFile(
      thirdPath,
      thirdSql + "\nINSERT INTO missing_relation VALUES (1);\n",
    );
    assert.match(run(["migrate"], true), /Migration 000003_failure failed/);
    assert.match(run(["status"]), /failed 000003_failure/);
    assert.match(run(["drift"], true), /Migration 000003_failure is failed/);
    assert.match(run(["migrate"], true), /use resolve/);
    if (dialect === "postgres") {
      const rows = await client.rawQuery(
        "SELECT column_name FROM information_schema.columns WHERE table_name='records' AND column_name='after_failure'",
      );
      assert.equal(rows.length, 0);
    } else {
      assert.equal(
        (
          await client.rawQuery(
            `SHOW COLUMNS FROM ${q("records")} LIKE 'after_failure'`,
          )
        ).length,
        1,
      );
      await client.rawCommand(
        `ALTER TABLE ${q("records")} DROP COLUMN ${q("after_failure")}`,
      );
    }
    assert.match(
      run(["resolve", "000003_failure", "--rolled-back"]),
      /Resolved/,
    );
    await writeFile(thirdPath, thirdSql);
    assert.match(run(["migrate"]), /Applied 000003_failure/);
    assert.match(run(["status"]), /applied 000003_failure/);
    assert.match(
      run(["resolve", "000003_failure", "--applied"], true),
      /Only the last/,
    );
    const fourthTable = table(
      "records",
      { ...thirdTable.columns, repaired: column.integer().nullable() },
      { primaryKey: ["id"] },
    );
    const fourth = await writeMigration(
      { ...config, tables: [fourthTable] },
      "manual_repair",
    );
    const fourthPath = path.join(fourth.directory!, "migration.sql");
    const fourthSql = await readFile(fourthPath, "utf8");
    await writeFile(
      fourthPath,
      fourthSql + "\nINSERT INTO missing_relation VALUES (1);\n",
    );
    assert.match(
      run(["migrate"], true),
      /Migration 000004_manual_repair failed/,
    );
    if (dialect === "postgres") await client.rawCommand(fourthSql);
    assert.match(
      run(["resolve", "000004_manual_repair", "--applied"]),
      /Resolved/,
    );
    assert.match(run(["migrate"]), /No pending/);
    // Snapshot modifications and missing files must also be detected.
    const snapshotPath = path.join(next.directory!, "snapshot.json");
    const snapshot = await readFile(snapshotPath, "utf8");
    await writeFile(snapshotPath, snapshot + "\n");
    assert.match(run(["status"], true), /checksum mismatch/);
    await writeFile(snapshotPath, snapshot);
    const fifthTable = table(
      "records",
      { ...fourthTable.columns, bundled: column.integer().nullable() },
      {
        primaryKey: ["id"],
        foreignKeys: {
          records_bundled: {
            columns: ["bundled"],
            references: { table: "bundled_targets", columns: ["id"] },
            onDelete: "SET NULL",
            onUpdate: "CASCADE",
          },
        },
      },
    );
    await writeMigration(
      {
        ...config,
        tables: [
          fifthTable,
          table(
            "bundled_targets",
            { id: column.integer() },
            { primaryKey: ["id"] },
          ),
        ],
      },
      "bundled",
    );
    const embedded = await readMigrationHistory(config.outDir);
    for (const extension of ["cjs", "mjs"]) {
      const artifact = path.join(deploy, "migration." + extension);
      assert.match(
        run(["build", "--out", artifact], false, {
          MIGRATION_TEST_DB: "BUILD_DATABASE_MUST_NOT_BE_EMBEDDED",
        }),
        /Built/,
      );
      assert.ok(
        !(await readFile(artifact, "utf8")).includes(
          "BUILD_DATABASE_MUST_NOT_BE_EMBEDDED",
        ),
      );
    }
    await rm(scratch, { recursive: true, force: true });
    const execute = (extension: string, ...args: string[]) =>
      execFileSync(
        process.execPath,
        [path.join(deploy, "migration." + extension), ...args],
        {
          cwd: deploy,
          env: {
            ...process.env,
            MIGRATION_TEST_DB: database,
            NODE_PATH: "",
            NODE_OPTIONS: "",
          },
          encoding: "utf8",
          timeout: 15000,
        },
      );
    assert.equal(execute("mjs", "seed", "--list").trim(), "demo\nverify");
    assert.match(execute("cjs", "seed", "demo"), /Seeded demo/);
    assert.match(execute("mjs", "seed", "verify"), /Seeded verify/);
    assert.match(execute("cjs", "list"), /000005_bundled/);
    assert.match(execute("mjs", "--help"), /migrate/);
    assert.match(execute("cjs", "status"), /pending 000005_bundled/);
    assert.match(execute("cjs", "migrate"), /Applied 000005_bundled/);
    assert.match(execute("mjs", "migrate"), /No pending/);
    assert.match(
      execute("cjs", "drift"),
      /No schema drift against 000005_bundled/,
    );
    assert.match(
      execute("mjs", "drift"),
      /No schema drift against 000005_bundled/,
    );
    assert.match(execute("mjs", "status", "--check"), /applied 000005_bundled/);
    const applied = await client.rawQuery(
      "SELECT checksum FROM _kataori_migrations WHERE name='000005_bundled'",
    );
    assert.equal(applied[0].checksum, embedded[4].checksum);
    await client.rawCommand(
      `INSERT INTO ${q("bundled_targets")} (id) VALUES (1)`,
    );
    await assert.rejects(
      client.rawCommand(
        `INSERT INTO ${q("records")} (id,bundled) VALUES (2,999)`,
      ),
    );
    await client.rawCommand(
      `INSERT INTO ${q("records")} (id,bundled) VALUES (2,1)`,
    );
    await client.rawCommand(
      `UPDATE ${q("bundled_targets")} SET id=3 WHERE id=1`,
    );
    assert.equal(
      Number(
        (
          await client.rawQuery(
            `SELECT bundled FROM ${q("records")} WHERE id=2`,
          )
        )[0].bundled,
      ),
      3,
    );
    await client.rawCommand(`DELETE FROM ${q("bundled_targets")} WHERE id=3`);
    assert.equal(
      (
        await client.rawQuery(`SELECT bundled FROM ${q("records")} WHERE id=2`)
      )[0].bundled,
      null,
    );
  } finally {
    await client.release();
    if (created)
      await admin.rawCommand(`DROP DATABASE ${admin.sql.escapeId(database)}`);
    await admin.release();
    await rm(scratch, { recursive: true, force: true });
    await rm(deploy, { recursive: true, force: true });
  }
}
