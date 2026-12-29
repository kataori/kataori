import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MysqlClient } from "@kataori/db/mysql";
import { PostgresClient } from "@kataori/db/postgres";
import { column, table } from "@kataori/db/schema";
import {
  createQueryRunner,
  entityFromTable,
  type QueryRunner,
} from "@kataori/entity";
import { generateMigration } from "@kataori/migration";
import {
  mysqlTestPort,
  postgresTestPort,
} from "../../helpers/databasePorts.js";
import { verifyBigintIds } from "./bigint-id-cases.js";
import { verifySchemaDump } from "./dump-schema-cases.js";
import { verifyNativeColumns } from "./native-column-cases.js";
import { verifyRelationFilters } from "./relation-filter-cases.js";
import { verifyUuidGlobalIds } from "./uuid-global-id-cases.js";

export async function verifySchemaMigration(dialect: "mysql" | "postgres") {
  const database = `kataori_schema_${randomUUID().replaceAll("-", "")}`;
  const settings =
    dialect === "mysql"
      ? {
          host: process.env.TEST_DB_HOST ?? "127.0.0.1",
          port: mysqlTestPort,
          user: process.env.TEST_DB_USER ?? "root",
          password: process.env.TEST_DB_PASSWORD ?? "",
        }
      : {
          host: process.env.TEST_PG_HOST ?? "127.0.0.1",
          port: postgresTestPort,
          user: process.env.TEST_PG_USER ?? "postgres",
          password: process.env.TEST_PG_PASSWORD ?? "",
        };
  const admin =
    dialect === "mysql"
      ? new MysqlClient(settings)
      : new PostgresClient({ ...settings, database: "postgres" });
  let created = false;
  let client: MysqlClient | PostgresClient | undefined;
  try {
    await admin.rawCommand(`CREATE DATABASE ${admin.sql.escapeId(database)}`);
    created = true;
    client =
      dialect === "mysql"
        ? new MysqlClient({ ...settings, database })
        : new PostgresClient({ ...settings, database });
    await verifySchemaDump(client, database);
    await verifyNativeColumns(client);
    await verifyUuidGlobalIds(client);
    await verifyBigintIds(client);
    await verifyRelationFilters(client);
    const first = table(
      "accounts",
      {
        id: column.bigint().autoIncrement(),
        name: column.varchar(40),
        balance: column.decimal(38, 18),
        active: column.boolean().default(true),
        old: column.integer().nullable(),
        created_at: column.timestamp().nullable(),
      },
      {
        primaryKey: ["id"],
        indexes: {
          accounts_name: { columns: ["name"], unique: true },
          accounts_old: { columns: ["old"] },
        },
      },
    );
    const initial = generateMigration({ dialect, tables: [first] });
    for (const statement of initial.statements)
      await client.rawCommand(statement);
    const q = (name: string) => client!.sql.escapeId(name);
    await client.rawCommand(
      `INSERT INTO ${q("accounts")} (${q("name")}, ${q("balance")}) VALUES ('Alice', '9007199254740993.123456789012345678')`,
    );
    const Account = entityFromTable("Account", first, [
      "id",
      "name",
      "balance",
      "active",
      "created_at",
    ])
      .defaultSelection(["id", "name", "balance", "active", "created_at"])
      .build();
    const runner = createQueryRunner({ Account }, { client });
    assert.deepEqual(await runner("Account").findById("1"), {
      id: "1",
      name: "Alice",
      balance: "9007199254740993.123456789012345678",
      active: true,
      created_at: null,
    });
    const second = table(
      "accounts",
      {
        id: column.bigint().autoIncrement(),
        name: column.varchar(100),
        balance: column.decimal(38, 18),
        active: column.boolean().default(false),
        created_at: column.timestamp().nullable(),
        nickname: column.varchar(30).default("it's fine"),
      },
      {
        primaryKey: ["id"],
        indexes: {
          accounts_name: { columns: ["name"] },
          accounts_balance: { columns: ["balance"] },
        },
      },
    );
    const change = generateMigration({
      dialect,
      tables: [second],
      previous: initial.snapshot,
    });
    for (const statement of change.statements)
      await client.rawCommand(statement);
    const rows = await client.rawQuery(
      `SELECT ${q("nickname")} FROM ${q("accounts")}`,
    );
    assert.equal(rows[0].nickname, "it's fine");
    assert.equal(
      (await runner("Account").findById("1"))?.balance,
      "9007199254740993.123456789012345678",
    );
    assert.equal(
      generateMigration({
        dialect,
        tables: [second],
        previous: change.snapshot,
      }).sql,
      "",
    );
    const removal = generateMigration({
      dialect,
      tables: [],
      previous: change.snapshot,
    });
    for (const statement of removal.statements)
      await client.rawCommand(statement);

    if (dialect === "mysql")
      await client.rawCommand("SET SESSION sql_mode = 'STRICT_ALL_TABLES'");
    for (const kind of dialect === "mysql"
      ? (["tinyint", "smallint"] as const)
      : (["smallint"] as const)) {
      const min = kind === "tinyint" ? -128 : -32768;
      const max = kind === "tinyint" ? 127 : 32767;
      const name = kind + "_counters";
      const source = table(
        name,
        {
          id: column[kind]().autoIncrement(),
          value: column[kind]().default(min),
        },
        { primaryKey: ["id"] },
      );
      const initial = generateMigration({ dialect, tables: [source] });
      for (const sql of initial.statements) await client.rawCommand(sql);
      await client.rawCommand(
        "INSERT INTO " +
          q(name) +
          " (" +
          q("value") +
          ") VALUES (" +
          min +
          "), (" +
          max +
          ")",
      );
      const Counter = entityFromTable("Counter", source, ["id", "value"])
        .defaultSelection(["id", "value"])
        .build();
      const counters: QueryRunner<{ Counter: typeof Counter }> =
        createQueryRunner({ Counter }, { client });
      assert.deepEqual(await counters("Counter").findById(1), {
        id: 1,
        value: min,
      });
      assert.deepEqual(await counters("Counter").findById(2), {
        id: 2,
        value: max,
      });
      await assert.rejects(
        client.rawCommand(
          "INSERT INTO " +
            q(name) +
            " (" +
            q("value") +
            ") VALUES (" +
            (max + 1) +
            ")",
        ),
      );
      const wider = table(
        name,
        { id: source.columns.id, value: column.integer().default(min) },
        { primaryKey: ["id"] },
      );
      const expanded = generateMigration({
        dialect,
        tables: [wider],
        previous: initial.snapshot,
      });
      for (const sql of expanded.statements) await client.rawCommand(sql);
      await client.rawCommand(
        "INSERT INTO " +
          q(name) +
          " (" +
          q("value") +
          ") VALUES (" +
          (max + 1) +
          ")",
      );
      const narrowed = generateMigration({
        dialect,
        tables: [source],
        previous: expanded.snapshot,
      });
      // The old width cannot hold the row just inserted. SQL generation must not hide that failure.
      await assert.rejects(async () => {
        for (const sql of narrowed.statements) await client!.rawCommand(sql);
      });
      const drop = generateMigration({
        dialect,
        tables: [],
        previous: expanded.snapshot,
      });
      for (const sql of drop.statements) await client.rawCommand(sql);
    }
  } finally {
    try {
      await client?.release();
    } finally {
      try {
        if (created)
          await admin.rawCommand(
            `DROP DATABASE ${admin.sql.escapeId(database)}`,
          );
      } finally {
        await admin.release();
      }
    }
  }
}
