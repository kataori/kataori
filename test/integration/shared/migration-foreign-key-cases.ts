import assert from "node:assert/strict";
import { type DBClient, qe } from "@kataori/db";
import { column, type Table, table } from "@kataori/db/schema";
import { createQueryRunner, entityFromTable, gql } from "@kataori/entity";
import {
  type createSqlRecorder,
  createTestFactory,
  insertWithChildren,
  withTestTransaction,
} from "@kataori/entity/testing";
import { schemaDifferences } from "../../../packages/migration/src/exec/drift.js";
import {
  generateMigration,
  type SchemaSnapshot,
} from "../../../packages/migration/src/index.js";

/** Runs only inside verifyMigrationApply's randomly named, disposable database. */
export async function verifyForeignKeys(
  client: DBClient,
  dialect: "mysql" | "postgres",
  recorder: ReturnType<typeof createSqlRecorder>,
) {
  const q = (name: string) => client.sql.escapeId(name);
  let previous: SchemaSnapshot | undefined;
  const apply = async (tables: readonly Table[]) => {
    const plan = generateMigration({ dialect, tables, previous });
    for (const sql of plan.statements) await client.rawCommand(sql);
    assert.deepEqual(await schemaDifferences(client, plan.snapshot), []);
    previous = plan.snapshot;
    assert.equal(generateMigration({ dialect, tables, previous }).sql, "");
  };
  // Each generated physical type and stored default must round-trip through the catalog.
  await apply([
    table(
      "drift_types",
      {
        id: column.integer().autoIncrement(),
        amount: column.decimal(38, 18).default("001.230"),
        enabled: column.boolean().default(false),
        uuid_key: column.uuidv7(),
        uuid_default: column
          .uuid()
          .default("017f22e2-79b0-7abb-8123-000000000000"),
        signed_value: column.bigint().default("-9007199254740993"),
        ts: column.timestamp().default("2025-01-02 00:00:00.123000"),
        title: column.varchar(40).default("a'b"),
        body: column.text().nullable(),
        small: column.smallint().default(-10),
        ...(dialect === "mysql" ? { tiny: column.tinyint() } : {}),
      },
      { primaryKey: ["id"] },
    ),
  ]);
  await apply([]);
  if (dialect === "mysql") {
    const columns = {
      inherited: column.text(),
      code: column.varchar(30).charset("ascii").collation("ascii_bin"),
    };
    await apply([
      table("labels", columns, { charset: "latin1", collation: "latin1_bin" }),
    ]);
    const next = table(
      "labels",
      { ...columns, added: column.text() },
      { collation: "utf8mb4_bin" },
    );
    await apply([next]);
    assert.deepEqual(
      (
        await client.rawQuery(
          "SELECT column_name AS col, collation_name AS coll FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='labels' ORDER BY column_name",
        )
      ).map((row) => [row.col, row.coll]),
      [
        ["added", "utf8mb4_bin"],
        ["code", "ascii_bin"],
        ["inherited", "latin1_bin"],
      ],
    );
    await client.rawCommand(
      "ALTER TABLE labels COLLATE latin1_bin, MODIFY code VARCHAR(30) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL",
    );
    const drift = await schemaDifferences(client, previous!);
    assert.deepEqual(drift, [
      "labels.column code charset: expected ascii, actual latin1",
      "labels.column code collation: expected ascii_bin, actual latin1_bin",
      "labels.default collation: expected utf8mb4_bin, actual latin1_bin",
    ]);
    await apply([
      table("labels", { ...next.columns, code: column.varchar(30) }),
    ]);
    await apply([]);
  }
  const parent = (wide = false, indexName = "fk_parent_key") =>
    table(
      "fk_parents",
      {
        id: column.integer().autoIncrement(),
        tenant: column.integer(),
        code: wide ? column.bigint() : column.integer(),
      },
      {
        primaryKey: ["id"],
        indexes: { [indexName]: { columns: ["tenant", "code"], unique: true } },
      },
    );
  const child = (wide = false, cascade = true, explicitIndex = false) =>
    table(
      "fk_children",
      {
        id: column.integer(),
        tenant: column.integer().nullable(),
        code: (wide ? column.bigint() : column.integer()).nullable(),
      },
      {
        primaryKey: ["id"],
        indexes: explicitIndex
          ? { fk_child_lookup: { columns: ["tenant", "code", "id"] } }
          : {},
        foreignKeys: {
          fk_child_parent: {
            columns: ["tenant", "code"],
            references: { table: "fk_parents", columns: ["tenant", "code"] },
            onUpdate: "CASCADE",
            onDelete: cascade ? "CASCADE" : "SET NULL",
          },
        },
      },
    );
  await apply([child(), parent()]);
  await withTestTransaction(client, async (tx) => {
    const fixture = await recorder.capture(() =>
      insertWithChildren(tx, {
        parent: createTestFactory(parent()),
        values: { tenant: 7, code: 42 },
        children: createTestFactory(child()),
        rows: [{}, {}],
      }),
    );
    assert.equal(fixture.count, 3);
    assert.ok(fixture.result.parent.id > 0);
    assert.deepEqual(
      fixture.result.children.map((r) => [r.tenant, r.code]),
      [
        [7, 42],
        [7, 42],
      ],
    );
    const Child = entityFromTable("Child", child(), ["id"]).build();
    const Parent = entityFromTable("Parent", parent(), ["id"])
      .addEntityField("children", Child, {
        array: true,
        condition: (p, c) =>
          qe.and(
            qe.eq(qe.field(p, "tenant"), qe.field(c, "tenant")),
            qe.eq(qe.field(p, "code"), qe.field(c, "code")),
          ),
      })
      .addAggregateField(
        "childCount",
        gql.type("Int"),
        { relation: "children", op: "count" },
        Number,
      )
      .build();
    const runner = createQueryRunner(
      { Parent, Child },
      { client: tx, relationStrategy: "joined" },
    )("Parent");
    const plain = await recorder.capture(() =>
      runner.fetch({ target: ["id"] }),
    );
    assert.equal(plain.count, 1);
    assert.doesNotMatch(plain.statements[0], /fk_children/i);
    const counts = await recorder.capture(() =>
      runner.fetch({ target: ["id", "childCount"] }),
    );
    assert.equal(counts.count, 1);
    assert.equal(counts.result[0].childCount, 2);
    const repeated = await recorder.capture(() =>
      runner.fetchCursorPage({
        limit: 1,
        target: ["id", "childCount"],
        orderBy: [{ field: "childCount", direction: "DESC" }],
      }),
    );
    assert.equal(repeated.count, counts.count);
    assert.equal(repeated.result.items[0].childCount, 2);
    const related = await recorder.capture(() =>
      runner.fetch({
        target: ["id", { name: "children", fields: () => ["id"] }],
      }),
    );
    assert.equal(related.count, 1);
    assert.match(related.statements[0], /fk_children/i);
    assert.equal(related.result[0].children.length, 2);
  });
  await assert.rejects(
    client.withTransaction(async (tx) => {
      await insertWithChildren(tx, {
        parent: createTestFactory(parent()),
        children: createTestFactory(child()),
        rows: [{ id: 100 }, { id: 100 }],
      }).catch(() => {});
    }),
  );
  assert.deepEqual(await client.rawQuery("SELECT id FROM fk_parents"), []);
  assert.deepEqual(await client.rawQuery("SELECT id FROM fk_children"), []);
  const original = previous!;
  await client.rawCommand(
    "ALTER TABLE fk_children DROP " +
      (dialect === "mysql" ? "FOREIGN KEY" : "CONSTRAINT") +
      " fk_child_parent",
  );
  const missing = await schemaDifferences(client, original);
  assert.deepEqual(missing, [
    "fk_children.foreign key fk_child_parent: expected (tenant, code) REFERENCES fk_parents(tenant, code) ON DELETE CASCADE ON UPDATE CASCADE, actual <absent>",
  ]);
  await client.rawCommand(
    "ALTER TABLE fk_children ADD CONSTRAINT fk_child_parent FOREIGN KEY (tenant,code) REFERENCES fk_parents(tenant,code) ON DELETE CASCADE ON UPDATE CASCADE",
  );

  await assert.rejects(
    client.rawCommand(
      `INSERT INTO ${q("fk_children")} (id,tenant,code) VALUES (1,1,10)`,
    ),
  );
  await client.rawCommand(
    `INSERT INTO ${q("fk_parents")} (id,tenant,code) VALUES (1,1,10)`,
  );
  await client.rawCommand(
    `INSERT INTO ${q("fk_children")} (id,tenant,code) VALUES (1,1,10)`,
  );
  await client.rawCommand(`UPDATE ${q("fk_parents")} SET code=20 WHERE id=1`);
  assert.equal(
    Number(
      (await client.rawQuery(`SELECT code FROM ${q("fk_children")}`))[0].code,
    ),
    20,
  );
  // Drop/recreate constraints before changing both endpoint types, parent unique indexes and child indexes.
  await apply([child(true, true, true), parent(true, "fk_parent_new_key")]);
  await client.rawCommand(`DELETE FROM ${q("fk_parents")} WHERE id=1`);
  assert.equal(
    (await client.rawQuery(`SELECT * FROM ${q("fk_children")}`)).length,
    0,
  );
  await apply([child(true, false, true), parent(true, "fk_parent_new_key")]);
  await client.rawCommand(
    `INSERT INTO ${q("fk_parents")} (id,tenant,code) VALUES (1,1,10)`,
  );
  await client.rawCommand(
    `INSERT INTO ${q("fk_children")} (id,tenant,code) VALUES (1,1,10)`,
  );
  await client.rawCommand(`DELETE FROM ${q("fk_parents")} WHERE id=1`);
  const row = (
    await client.rawQuery(`SELECT tenant,code FROM ${q("fk_children")}`)
  )[0];
  assert.equal(row.tenant, null);
  assert.equal(row.code, null);
  // Remove the referenced table and the child columns in one migration.
  await apply([
    table("fk_children", { id: column.integer() }, { primaryKey: ["id"] }),
  ]);
  await apply([]);
  // Mutual and self references work independently of table ordering, including dropping the cycle.
  const a = table(
    "fk_a",
    { id: column.integer(), parent: column.integer().nullable() },
    {
      primaryKey: ["id"],
      foreignKeys: {
        fk_a_b: {
          columns: ["parent"],
          references: { table: "fk_b", columns: ["id"] },
        },
        fk_a_self: {
          columns: ["parent"],
          references: { table: "fk_a", columns: ["id"] },
        },
      },
    },
  );
  const b = table("fk_b", a.columns, {
    primaryKey: ["id"],
    foreignKeys: {
      fk_b_a: {
        columns: ["parent"],
        references: { table: "fk_a", columns: ["id"] },
      },
    },
  });
  await apply([b, a]);
  await client.rawCommand(`INSERT INTO ${q("fk_a")} (id) VALUES (1)`);
  await client.rawCommand(`INSERT INTO ${q("fk_b")} (id,parent) VALUES (1,1)`);
  await assert.rejects(
    client.rawCommand(`DELETE FROM ${q("fk_a")} WHERE id=1`),
  );
  await apply([]);
}
