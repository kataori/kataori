import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { DBClient } from "@kataori/db";
import { column, type Table, table } from "@kataori/db/schema";
import { createTestFactory } from "@kataori/db/testing";
import { dumpDatabaseSchema, generateMigration } from "@kataori/migration";
import { schemaDifferences } from "../../../packages/migration/src/exec/drift.js";
import {
  mysqlTestPort,
  postgresTestPort,
} from "../../helpers/databasePorts.js";

async function verifyDumpConsumers(dir: string, dialect: DBClient["dialect"]) {
  const cli = path.resolve("packages/cli/src/index.mjs");
  const args = { cwd: dir, encoding: "utf8" } as const;
  const run = (...command: string[]) =>
    execFileSync(
      process.execPath,
      [cli, ...command, "-c", "consumer.config.ts"],
      args,
    );
  await writeFile(
    path.join(dir, "consumer.config.ts"),
    `import { defineMigrationConfig } from "@kataori/migration";
import { tables } from "./schema.js";
export default defineMigrationConfig({ dialect: "${dialect}", tables });`,
  );
  const sql = run("generate", "initial", "--dry-run");
  assert.match(sql, /CREATE TABLE ["`]dump_child["`]/);
  assert.match(sql, /CONSTRAINT ["`]positive_tenant["`] CHECK/);
  assert.match(run("doc"), /### Check constraints/);
  run("scaffold-entities", "--schema", "./schema.ts", "--out", "./entities");
  await writeFile(
    path.join(dir, "types.mts"),
    `import { table_dump_parent } from "./schema.js";
export const price: string = table_dump_parent.columns.price.parse("9007199254740993.1000");
export const state: "ok" | "can't" | "a,b" = table_dump_parent.columns.state.parse("ok");`,
  );
  await writeFile(
    path.join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        module: "NodeNext",
        target: "ES2022",
        strict: true,
        skipLibCheck: true,
        noEmit: true,
      },
      files: [
        "types.mts",
        "consumer.config.ts",
        "entities/entity.dump_parent.ts",
      ],
    }),
  );
  execFileSync(
    process.execPath,
    [path.resolve("node_modules/typescript/bin/tsc"), "-p", dir],
    args,
  );
}

export async function verifySchemaDump(client: DBClient, database: string) {
  const dialect = client.dialect;
  const empty = await dumpDatabaseSchema(client);
  const root = table(
    "dump_parent",
    {
      z_id: column.bigint().autoIncrement(),
      tenant: column.integer(),
      title: column.varchar(40).default("it's a title"),
      state: column.enum("dump_state", ["ok", "can't", "a,b"]),
      price: column.decimal(30, 4).default("9007199254740993.1000"),
      ...(dialect === "postgres"
        ? {
            labels: column
              .array(column.enum("dump_state", ["ok", "can't", "a,b"]))
              .nullable(),
            metadata: column.jsonb().nullable(),
            day: column.date().default("2025-01-01"),
            start_time: column.time(3).default("12:34:56.123"),
            initials: column.char(3).default("abc"),
            approx: column.real().default(0.5),
            measurement: column.doublePrecision().default(-2.75),
            created: column.timestamptz().defaultNow(),
            serial_number: column.integer().autoIncrement("serial"),
            identity_number: column.bigint().autoIncrement("always"),
          }
        : {
            tiny_count: column.tinyint({ unsigned: true }).default(255),
            small_count: column.smallint({ unsigned: true }).default(65535),
            medium_count: column
              .mediumint({ unsigned: true })
              .default(16777215),
            item_count: column.integer({ unsigned: true }).default(4294967295),
            big_count: column
              .bigint({ unsigned: true })
              .default("18446744073709551615"),
          }),
    },
    {
      primaryKey: ["z_id"],
      checks: {
        positive_tenant: "tenant > 0",
        ordered_price: "price >= tenant AND tenant < 100",
        nonnegative_price: "price >= 0",
        nonempty_title: "title <> 'can''t'",
      },
      indexes: { dump_pair: { columns: ["tenant", "z_id"], unique: true } },
      ...(dialect === "mysql"
        ? { charset: "utf8mb4", collation: "utf8mb4_bin" }
        : {
            tiny_count: column.tinyint({ unsigned: true }).default(255),
            small_count: column.smallint({ unsigned: true }).default(65535),
            medium_count: column
              .mediumint({ unsigned: true })
              .default(16777215),
            item_count: column.integer({ unsigned: true }).default(4294967295),
            big_count: column
              .bigint({ unsigned: true })
              .default("18446744073709551615"),
          }),
    },
  );
  const child = table(
    "dump_child",
    {
      tenant: column.integer(),
      owner: column.bigint(),
      note: column.text().nullable(),
    },
    {
      ...(dialect === "mysql" && {
        checks: { dump_owner: "note IS NULL OR note <> ''" },
      }),
      foreignKeys: {
        dump_owner: {
          columns: ["tenant", "owner"],
          references: { table: root.name, columns: ["tenant", "z_id"] },
          onDelete: "CASCADE",
        },
      },
    },
  );
  const apply = async (tables: readonly Table[]) => {
    for (const sql of generateMigration({ dialect, tables }).statements)
      await client.rawCommand(sql);
  };
  const drop = async () => {
    await client.rawCommand("DROP TABLE dump_child");
    await client.rawCommand("DROP TABLE dump_parent");
    if (dialect === "postgres") await client.rawCommand("DROP TYPE dump_state");
  };
  await apply([root, child]);
  await client.rawCommand(
    "INSERT INTO dump_parent (tenant, state, title) VALUES (1, 'ok', 'row-only marker')",
  );
  if (dialect === "postgres")
    await client.rawCommand(
      "ALTER TABLE dump_parent ALTER COLUMN created SET DEFAULT now()",
    );
  const baseline = generateMigration({
    dialect,
    tables: [root, child],
  }).snapshot;
  assert.deepEqual(await schemaDifferences(client, baseline), []);
  await client.rawCommand(
    "CREATE TABLE _kataori_migrations (unmanaged_date DATE)",
  );
  const source = await client.withTransaction(dumpDatabaseSchema);
  assert.doesNotMatch(source, /_kataori_migrations|row-only marker/);
  const dir = await mkdtemp(path.resolve("test/.dump-schema-"));
  try {
    const file = path.join(dir, "schema.ts");
    const config = path.join(dir, "migration.config.ts");
    const clientClass = dialect === "mysql" ? "MysqlClient" : "PostgresClient";
    const prefix = dialect === "mysql" ? "TEST_DB_" : "TEST_PG_";
    await writeFile(
      config,
      `import { ${clientClass} } from "@kataori/db/${dialect}";
export default { dialect: "${dialect}", tables: [], connect: () => new ${clientClass}({
  database: ${JSON.stringify(database)}, host: process.env.${prefix}HOST ?? "127.0.0.1",
  port: ${dialect === "mysql" ? mysqlTestPort : postgresTestPort},
  user: process.env.${prefix}USER ?? "${dialect === "mysql" ? "root" : "postgres"}",
  password: process.env.${prefix}PASSWORD ?? "",
}) };`,
    );
    execFileSync(process.execPath, [
      path.resolve("packages/cli/src/index.mjs"),
      "dump-schema",
      "--config",
      config,
      "--out",
      file,
    ]);
    assert.equal(await readFile(file, "utf8"), source);
    await verifyDumpConsumers(dir, dialect);
    const { tables } = (await import(pathToFileURL(file).href)) as {
      tables: Table[];
    };
    const parent = tables.find((t) => t.name === "dump_parent")!;
    assert.deepEqual(Object.keys(parent.columns), Object.keys(root.columns));
    assert.equal(
      parent.columns.price.definition.default,
      "9007199254740993.1000",
    );
    assert.deepEqual(parent.columns.state.definition.values, [
      "ok",
      "can't",
      "a,b",
    ]);
    assert.ok(parent.checks?.positive_tenant);
    assert.ok(parent.checks?.ordered_price);
    assert.deepEqual(parent.indexes.dump_pair, {
      columns: ["tenant", "z_id"],
      unique: true,
    });
    assert.deepEqual(
      tables.find((t) => t.name === "dump_child")?.foreignKeys.dump_owner
        .references,
      { table: "dump_parent", columns: ["tenant", "z_id"] },
    );
    await drop();
    await apply(tables);
    assert.equal(await dumpDatabaseSchema(client), source);
    assert.deepEqual(await schemaDifferences(client, baseline), []);
    await client.rawCommand(
      "INSERT INTO dump_parent (tenant,state) VALUES (2,'ok')",
    );
    if (dialect === "postgres") {
      const [row] = await client.rawQuery(
        "SELECT serial_number,identity_number,created FROM dump_parent WHERE tenant=2",
      );
      assert.equal(row.serial_number, 1);
      assert.equal(String(row.identity_number), "1");
      assert.ok(row.created);
      const fixture = await createTestFactory(root).insertRow(client, {
        tenant: 2,
      });
      assert.ok("serial_number" in fixture);
      assert.equal(fixture.serial_number, 2);
      assert.equal(fixture.identity_number, "2");
      assert.ok(fixture.created);
      await client.rawCommand(
        "ALTER TABLE dump_parent ADD COLUMN borrowed integer DEFAULT nextval('dump_parent_serial_number_seq'::regclass)",
      );
      await assert.rejects(
        dumpDatabaseSchema(client),
        /dump_parent.borrowed: Unsupported default expression/,
      );
      await client.rawCommand("ALTER TABLE dump_parent DROP COLUMN borrowed");
      await assert.rejects(
        client.rawCommand(
          "INSERT INTO dump_parent (tenant,state,identity_number) VALUES (2,'ok',42)",
        ),
        /identity/i,
      );
    } else {
      const [row] = await client.rawQuery(
        "SELECT big_count AS n FROM dump_parent WHERE tenant=2",
      );
      assert.equal(row.n, 18446744073709551615n);
    }
    await client.rawCommand("DELETE FROM dump_parent WHERE tenant=2");
    await client.rawCommand(
      "CREATE INDEX dump_desc ON dump_parent (tenant DESC)",
    );
    await assert.rejects(dumpDatabaseSchema(client), /dump_parent.dump_desc/);
    await client.rawCommand(
      dialect === "mysql"
        ? "DROP INDEX dump_desc ON dump_parent"
        : "DROP INDEX dump_desc",
    );
    await client.rawCommand(
      dialect === "mysql"
        ? "ALTER TABLE dump_parent COMMENT = 'Order details'"
        : "COMMENT ON TABLE dump_parent IS 'Order details'",
    );
    assert.match(
      await dumpDatabaseSchema(client),
      /"comment": "Order details"/,
    );
    const insert = (tenant: number) =>
      client.rawCommand(
        `INSERT INTO dump_parent (tenant,state) VALUES (${tenant},'ok')`,
      );
    await insert(1);
    await assert.rejects(insert(0), /check/i);
    await assert.rejects(
      client.rawCommand("UPDATE dump_parent SET tenant = 0 WHERE tenant = 1"),
      /check/i,
    );
    assert.equal(
      (await client.rawQuery("SELECT tenant FROM dump_parent"))[0].tenant,
      1,
    );
    const withMinimum = (min: number) =>
      table(root.name, root.columns, {
        ...root,
        checks: { ...root.checks, positive_tenant: `tenant >= ${min}` },
      });
    const alter = (from: Table, to: Table) =>
      generateMigration({
        dialect,
        tables: [to, child],
        previous: generateMigration({ dialect, tables: [from, child] })
          .snapshot,
      }).statements;
    const [tighten] = alter(root, withMinimum(2));
    await assert.rejects(client.rawCommand(tighten), /check/i);
    await assert.rejects(insert(0), /check/i);
    for (const sql of alter(root, withMinimum(0))) await client.rawCommand(sql);
    assert.ok(
      (await schemaDifferences(client, baseline)).some((d) =>
        d.includes("check positive_tenant"),
      ),
    );
    await insert(0);
    const without = table(root.name, root.columns, { ...root, checks: {} });
    for (const sql of alter(withMinimum(0), without))
      await client.rawCommand(sql);
    await insert(-1);
    const capped = table(
      root.name,
      { ...root.columns, cap: column.integer().nullable() },
      { ...without, checks: { cap_above_tenant: "cap >= tenant" } },
    );
    for (const sql of alter(without, capped)) await client.rawCommand(sql);
    await assert.rejects(
      client.rawCommand("UPDATE dump_parent SET cap = 0 WHERE tenant = 1"),
      /check/i,
    );
    assert.equal(
      (await client.rawQuery("SELECT cap FROM dump_parent WHERE tenant = 1"))[0]
        .cap,
      null,
    );
    for (const sql of alter(capped, without)) await client.rawCommand(sql);
    const special = dialect === "mysql" ? "NOT ENFORCED" : "NOT VALID";
    await client.rawCommand(
      `ALTER TABLE dump_parent ADD CONSTRAINT special_tenant CHECK (tenant >= 0) ${special}`,
    );
    await assert.rejects(
      dumpDatabaseSchema(client),
      /Unsupported CHECK attributes: dump_parent.special_tenant/,
    );
    const differences = await schemaDifferences(
      client,
      generateMigration({ dialect, tables: [without, child] }).snapshot,
    );
    assert.ok(
      differences.some(
        (d) => d.includes("special_tenant") && d.includes(special),
      ),
    );
    if (dialect === "postgres") {
      await client.rawCommand(
        "ALTER TABLE dump_parent DROP CONSTRAINT special_tenant",
      );
      await client.rawCommand(
        "ALTER TABLE dump_parent ADD CONSTRAINT local_tenant CHECK (tenant >= -1) NO INHERIT",
      );
      await assert.rejects(
        dumpDatabaseSchema(client),
        /Unsupported CHECK attributes: dump_parent.local_tenant/,
      );
      assert.ok(
        (
          await schemaDifferences(
            client,
            generateMigration({ dialect, tables: [without, child] }).snapshot,
          )
        ).some((d) => d.includes("local_tenant") && d.includes("NO INHERIT")),
      );
    }
    await drop();
    assert.equal(await dumpDatabaseSchema(client), empty);
    await client.rawCommand("DROP TABLE _kataori_migrations");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
