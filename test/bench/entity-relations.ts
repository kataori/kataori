import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { DBClient, SQLExecutor } from "@kataori/db";
import { qe } from "@kataori/db";
import { createQueryRunner, EntityBuilder, gql } from "@kataori/entity";
import { projectTestClient } from "../integration/shared/project-instance.js";

const dialect = process.argv[2];
assert.ok(
  dialect === "mysql" || dialect === "postgres",
  "Specify mysql or postgres",
);
const admin = projectTestClient(dialect);
const database = "kataori_relation_bench_" + randomUUID().replaceAll("-", "");
const db = projectTestClient(dialect, database);
type Strategy = "batch" | "joined";
const match = (p: string, c: string) =>
  qe.eq(qe.field(p, "id"), qe.field(c, "parent_id"));
function child<const Name extends string>(name: Name, table: string) {
  return new EntityBuilder(name, table, "id")
    .addColumn("id", gql.type("Int"), Number)
    .addColumn("label", gql.type("String"), String)
    .build();
}
const Left = child("Left", "left_items"),
  Right = child("Right", "right_items");
const Parent = new EntityBuilder("Parent", "parents", "id")
  .addColumn("id", gql.type("Int"), Number)
  .addEntityField("left", Left, { array: true, condition: match })
  .addEntityField("right", Right, { array: true, condition: match })
  .addAggregateField(
    "maximum",
    gql.type("Int"),
    { op: "max", relation: "left", column: "id" },
    Number,
  )
  .build();
const entities = { Parent, Left, Right };
function fetchPage(
  client: SQLExecutor,
  relationStrategy: Strategy,
  after?: string,
) {
  return createQueryRunner(entities, { client, relationStrategy })(
    "Parent",
  ).fetchCursorPage({
    limit: 16,
    after,
    orderBy: [{ field: "maximum", direction: "DESC" }],
    target: [
      "id",
      "maximum",
      { name: "left", fields: () => ["id", "label"] },
      { name: "right", fields: () => ["id", "label"] },
    ],
  });
}
async function snapshot(tx: SQLExecutor) {
  if (dialect === "mysql") {
    await tx.rawCommand("ROLLBACK");
    await tx.rawCommand("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await tx.rawCommand("START TRANSACTION");
  } else await tx.rawCommand("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
}
async function seed(db: DBClient, left: number, right: number) {
  await db.rawCommand("CREATE TABLE parents (id INT PRIMARY KEY)");
  await db.rawCommand(
    "INSERT INTO parents VALUES " +
      Array.from({ length: 48 }, (_, i) => "(" + (i + 1) + ")").join(","),
  );
  for (const [name, fanout] of [
    ["left_items", left],
    ["right_items", right],
  ] as const) {
    await db.rawCommand(
      `CREATE TABLE ${name} (id INT PRIMARY KEY,parent_id INT NOT NULL,label VARCHAR(32) NOT NULL)`,
    );
    await db.rawCommand(`CREATE INDEX ${name}_parent ON ${name}(parent_id,id)`);
    const rows = Array.from(
      { length: 48 * fanout },
      (_, i) => `(${i + 1},${1 + Math.floor(i / fanout)},'original')`,
    );
    await db.rawCommand("INSERT INTO " + name + " VALUES " + rows.join(","));
  }
}
async function sample(left: number, right: number) {
  await seed(db, left, right);
  const times = { batch: [] as number[], joined: [] as number[] };
  const metrics = new Map<
    Strategy,
    { selects: number; rows: number; jsonBytes: number; sql: string[] }
  >();
  await db.withTransaction(async (tx) => {
    await snapshot(tx);
    let expected: Awaited<ReturnType<typeof fetchPage>> | undefined;
    for (const strategy of ["joined", "batch"] as const) {
      const stats = { selects: 0, rows: 0, jsonBytes: 0, sql: [] as string[] };
      const observed: SQLExecutor = {
        dialect: tx.dialect,
        sql: tx.sql,
        rawCommand: (s) => tx.rawCommand(s),
        rawQuery: async (s, o) => {
          const rows = await tx.rawQuery(s, o);
          stats.sql.push(s);
          stats.selects++;
          stats.rows += rows.length;
          stats.jsonBytes += Buffer.byteLength(
            JSON.stringify(rows, (_key, v) =>
              typeof v === "bigint" ? String(v) : v,
            ),
          );
          return rows;
        },
      };
      const first = await fetchPage(observed, strategy);
      assert.ok(first.nextCursor);
      assert.deepEqual(
        first.items.map((v) => v.id),
        Array.from({ length: 16 }, (_, i) => 48 - i),
      );
      for (const row of first.items) {
        assert.deepEqual(
          row.left.map((v) => v.id),
          Array.from({ length: left }, (_, i) => (row.id - 1) * left + i + 1),
        );
        assert.deepEqual(
          row.right.map((v) => v.id),
          Array.from({ length: right }, (_, i) => (row.id - 1) * right + i + 1),
        );
        assert.equal(row.maximum, row.id * left);
      }
      if (expected) assert.deepEqual(first, expected);
      expected = first;
      const next = await fetchPage(tx, strategy, first.nextCursor);
      assert.deepEqual(
        next.items.map((v) => v.id),
        Array.from({ length: 16 }, (_, i) => 32 - i),
      );
      metrics.set(strategy, stats);
    }
    for (let round = 0; round < 26; round++) {
      for (const strategy of round % 2
        ? (["batch", "joined"] as const)
        : (["joined", "batch"] as const)) {
        const start = performance.now();
        const page = await fetchPage(tx, strategy);
        const elapsed = performance.now() - start;
        assert.deepEqual(expected, page);
        if (round >= 5) times[strategy].push(elapsed);
      }
    }
    for (const strategy of ["batch", "joined"] as const) {
      const sorted = times[strategy].sort((a, b) => a - b);
      console.log(
        JSON.stringify({
          dialect,
          left,
          right,
          strategy,
          ...metrics.get(strategy),
          medianMs: sorted[10],
          p95Ms: sorted[19],
          resultHash: createHash("sha256")
            .update(JSON.stringify(expected))
            .digest("hex"),
        }),
      );
    }
  });
  // Commit a change on another connection between parent and child SELECTs.
  for (const strategy of ["batch", "joined"] as const) {
    await db.withTransaction(async (tx) => {
      await snapshot(tx);
      let selects = 0;
      const client: SQLExecutor = {
        dialect: tx.dialect,
        sql: tx.sql,
        rawCommand: (s) => tx.rawCommand(s),
        rawQuery: async (s, o) => {
          const rows = await tx.rawQuery(s, o);
          if (++selects === 1)
            await db.rawCommand(
              "UPDATE left_items SET label='changed' WHERE parent_id=48",
            );
          return rows;
        },
      };
      const page = await fetchPage(client, strategy);
      assert.ok(selects > 1);
      assert.ok(page.items[0].left.every((v) => v.label === "original"));
    });
    await db.rawCommand(
      "UPDATE left_items SET label='original' WHERE parent_id=48",
    );
  }
  for (const name of ["right_items", "left_items", "parents"])
    await db.rawCommand("DROP TABLE " + name);
}
let created = false;
try {
  await admin.rawCommand("CREATE DATABASE " + database);
  created = true;
  await sample(1, 1);
  await sample(12, 16);
} finally {
  try {
    await db.release();
    if (created) await admin.rawCommand("DROP DATABASE " + database);
  } finally {
    await admin.release();
  }
}
