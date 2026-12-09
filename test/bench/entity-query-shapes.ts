import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type DBClient, qe } from "@kataori/db";
import {
  type AggregatePageStrategy,
  aggregatePageStrategy,
  createQueryRunner,
  EntityBuilder,
  gql,
} from "@kataori/entity";
import { projectTestClient } from "../integration/shared/project-instance.js";
import { measureLookups } from "./lookup-shapes.js";

const dialect = process.argv[2];
assert.ok(dialect === "mysql" || dialect === "postgres");
const report = (record: object) =>
  console.log(JSON.stringify({ dialect, ...record }));

// Alternate method order over three rounds; warm each method outside its timed block.
async function compare(
  label: string,
  methods: Record<string, () => Promise<unknown>>,
) {
  for (let round = 1; round <= 3; round++) {
    const entries = Object.entries(methods);
    if (round % 2 === 0) entries.reverse();
    for (const [method, run] of entries) {
      await run();
      const times: number[] = [];
      await Promise.all(
        Array.from({ length: 4 }, async () => {
          for (let i = 0; i < 12; i++) {
            const begin = performance.now();
            await run();
            times.push(performance.now() - begin);
          }
        }),
      );
      times.sort((a, b) => a - b);
      report({
        label,
        method,
        round,
        samples: times.length,
        p95ms: Number(times[Math.ceil(times.length * 0.95) - 1].toFixed(2)),
      });
    }
  }
}
const tenantSize = 2200;
async function seed(db: DBClient) {
  await db.rawCommand(
    "CREATE TABLE orders (id INT PRIMARY KEY, tenant INT NOT NULL, heavy INT NOT NULL)",
  );
  await db.rawCommand(
    "CREATE TABLE items (id INT PRIMARY KEY, order_id INT NOT NULL, amount INT NOT NULL, paid INT NOT NULL, hidden INT NOT NULL)",
  );
  const expected: {
    id: number;
    maximum: number;
    paid: number;
    heavy: boolean;
  }[] = [];
  let itemId = 0;
  for (let start = 0; start < tenantSize * 2; start += 80) {
    const orders: string[] = [],
      items: string[] = [];
    for (let pos = start; pos < Math.min(start + 80, tenantSize * 2); pos++) {
      const id = pos + 1,
        tenant = 1 + Math.floor(pos / tenantSize),
        rank = pos % tenantSize;
      const heavy =
        rank === 0 || rank === 1226 || (rank >= 1500 && rank % 8 === 0);
      const size = heavy ? 600 : 6;
      const maximum = (tenantSize - Math.floor(rank / 2)) * 10;
      const paid = rank % 5 === 4 ? rank % 3 : heavy ? 550 : 3 + (rank % 4);
      orders.push(`(${id},${tenant},${Number(heavy)})`);
      for (let i = 0; i < size; i++)
        items.push(
          `(${++itemId},${id},${maximum - (i % 2)},${Number(i < paid)},0)`,
        );
      items.push(`(${++itemId},${id},${maximum + 1},1,1)`);
      if (tenant === 1) expected.push({ id, maximum, paid, heavy });
    }
    await db.rawCommand("INSERT INTO orders VALUES " + orders.join(","));
    await db.rawCommand("INSERT INTO items VALUES " + items.join(","));
  }
  for (const ddl of [
    "CREATE INDEX tenant_orders ON orders(tenant,id)",
    "CREATE INDEX amount_order ON items(amount,order_id)",
    "CREATE INDEX order_amount ON items(order_id,amount)",
    "CREATE INDEX order_paid ON items(order_id,paid,hidden)",
  ])
    await db.rawCommand(ddl);
  for (const table of ["orders", "items"])
    await db.rawCommand(
      (dialect === "mysql" ? "ANALYZE TABLE " : "VACUUM ANALYZE ") + table,
    );
  return expected;
}
type Expected = Awaited<ReturnType<typeof seed>>;

async function deepPages(db: DBClient, expected: Expected) {
  const Item = new EntityBuilder("Item", "items", "id")
    .addColumn("id", gql.type("Int"), Number)
    .scope("visible", ({ field }) => qe.eq(field("hidden"), qe.value(0)))
    .build();
  const Order = new EntityBuilder("Order", "orders", "id")
    .scope("tenant", Number, ({ ctx, field }) =>
      qe.eq(field("tenant"), qe.value(ctx)),
    )
    .addColumn("id", gql.type("Int"), Number)
    .addEntityField("items", Item, {
      array: true,
      condition: (p, c) => qe.eq(qe.field(p, "id"), qe.field(c, "order_id")),
    })
    .addAggregateField(
      "maximum",
      gql.type("Int"),
      { relation: "items", op: "max", column: "amount" },
      Number,
    )
    .addAggregateField(
      "paid",
      gql.type("Int"),
      {
        relation: "items",
        op: "count",
        where: ({ field }) => qe.eq(field("paid"), qe.value(1)),
      },
      Number,
    )
    .build();
  let statement = "";
  const runner = createQueryRunner(
    { Order, Item },
    {
      client: {
        dialect: db.dialect,
        rawCommand: db.rawCommand.bind(db),
        rawQuery: (sql, options) => {
          statement = sql;
          return db.rawQuery(sql, options);
        },
      },
    },
  )("Order");
  const fetch = (strategy: AggregatePageStrategy, after: string | null) =>
    runner.fetchCursorPage({
      ctx: 1,
      target: ["id", "maximum"],
      limit: 20,
      after,
      where: ({ aggregate }) => qe.gte(aggregate("paid"), qe.value(3)),
      orderBy: [{ field: "maximum", direction: "DESC", nulls: "last" }],
      aggregatePageStrategy: strategy,
    });
  const sorted = expected
    .filter((x) => x.paid >= 3)
    .sort((a, b) => b.maximum - a.maximum || b.id - a.id)
    .map(({ id, maximum }) => ({ id, maximum }));
  let after: string | null = null;
  for (let page = 1; page <= 50; page++) {
    const boundary: string | null = after;
    const standard = (): ReturnType<typeof fetch> =>
      fetch(aggregatePageStrategy.standard, boundary);
    const indexed = (): ReturnType<typeof fetch> =>
      fetch(aggregatePageStrategy.childIndex, boundary);
    const result = await standard();
    assert.deepEqual(await indexed(), result);
    assert.deepEqual(result.items, sorted.slice((page - 1) * 20, page * 20));
    assert.ok(result.nextCursor);
    after = result.nextCursor;
    assert.match(statement, /EXISTS\s*\(/i);
    assert.match(statement, /OFFSET 2/i);
    // Replay the generated winner CTE separately, outside latency measurements.
    const start = statement.indexOf("WITH __kataori_probe AS (");
    const endMarker = "ORDER BY score DESC, parent_id DESC LIMIT 21)";
    const end = statement.indexOf(endMarker, start);
    assert.ok(
      start >= 0 && end > start,
      "Update the diagnostic if the winner CTE changes",
    );
    const [counts] = await db.rawQuery(
      statement.slice(start, end + endMarker.length) +
        " SELECT COUNT(*) AS n FROM __kataori_winners",
    );
    const winners = Number(counts.n);
    report({
      page,
      winners,
      route: winners === 21 ? "childIndex" : "standard",
    });
    if ([1, 10, 50].includes(page))
      await compare("page-" + page, { standard, childIndex: indexed });
  }
}
async function thresholds(db: DBClient, expected: Expected) {
  const from =
    " FROM items i WHERE i.order_id=o.id AND i.hidden=0 AND i.paid=1";
  const exact = "(SELECT COUNT(*)" + from + ")";
  for (const heavy of [0, 1]) {
    const root = " FROM orders o WHERE o.tenant=1 AND o.heavy=" + heavy;
    for (const display of [false, true]) {
      const countSQL =
        "SELECT o.id" +
        (display ? ",m.n" : "") +
        " FROM orders o CROSS JOIN LATERAL (SELECT COUNT(*) AS n" +
        from +
        ") m WHERE o.tenant=1 AND o.heavy=" +
        heavy +
        " AND m.n>=3 ORDER BY " +
        (display ? "m.n DESC," : "") +
        "o.id";
      const existsSQL =
        "SELECT o.id" +
        (display ? ", " + exact + " AS n" : "") +
        root +
        " AND EXISTS (SELECT 1" +
        from +
        " LIMIT 1 OFFSET 2) ORDER BY " +
        (display ? "n DESC," : "") +
        "o.id";
      const count = () => db.rawQuery(countSQL),
        exists = () => db.rawQuery(existsSQL);
      const rows = await count();
      assert.deepEqual(await exists(), rows);
      const refs = expected
        .filter((row) => row.paid >= 3 && Number(row.heavy) === heavy)
        .sort((a, b) => (display ? b.paid - a.paid : 0) || a.id - b.id);
      assert.deepEqual(
        rows.map((row) => [
          Number(row.id),
          ...(display ? [Number(row.n)] : []),
        ]),
        refs.map((row) => [row.id, ...(display ? [row.paid] : [])]),
      );
      const label =
        "threshold-" +
        (heavy ? "heavy" : "light") +
        "-" +
        (display ? "with-count-order" : "filter-only");
      for (const [method, sql] of Object.entries({
        count: countSQL,
        exists: existsSQL,
      })) {
        const plan = await db.rawQuery(
          (dialect === "mysql"
            ? "EXPLAIN ANALYZE "
            : "EXPLAIN (ANALYZE, BUFFERS) ") + sql,
          { rowsAsArray: true },
        );
        report({ label, method, plan: plan.map((r) => r[0]).join("\n") });
      }
      await compare(label, { count, exists });
    }
  }
}
const database = "kataori_query_bench_" + randomUUID().replaceAll("-", "");
const admin = projectTestClient(dialect),
  db = projectTestClient(dialect, database);
let created = false;
try {
  await admin.rawCommand("CREATE DATABASE " + database);
  created = true;
  if (process.argv[3] !== "lookup") {
    const expected = await seed(db);
    await deepPages(db, expected);
    await thresholds(db, expected);
  }
  await measureLookups(db, compare, report);
} finally {
  try {
    await db.release();
  } finally {
    try {
      if (created) await admin.rawCommand("DROP DATABASE " + database);
    } finally {
      await admin.release();
    }
  }
}
