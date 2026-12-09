import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DBClient } from "@kataori/db";
import { qe } from "@kataori/db";
import {
  aggregatePageStrategy,
  createQueryRunner,
  EntityBuilder,
  gql,
} from "@kataori/entity";
import { projectTestClient } from "../integration/shared/project-instance.js";
import {
  observePageQueries,
  type PageSample,
  summarizePageTimes,
  timePage,
} from "./page-timings.js";

const profile = process.argv[3]
  ? JSON.parse(readFileSync(process.argv[3], "utf8"))
  : {
      orders: [8000, 1800, 200],
      requests: [80, 80, 80],
      concurrency: [1, 4, 8],
    };
const timingBreakdown = profile.timingBreakdown === true;
function counts(value: unknown, label: string, min: number): number[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    !value.every((n) => Number.isSafeInteger(n) && n >= min)
  )
    throw new Error(label + " must contain integers >= " + min);
  return value;
}
const tenantSizes = counts(profile.orders, "orders", 40); // Two complete pages per tenant.
const requests = counts(profile.requests, "requests", 2);
const concurrencyLevels = counts(profile.concurrency, "concurrency", 1);
const paidMinimums =
  profile.paidCountMinimums === undefined
    ? undefined
    : counts(profile.paidCountMinimums, "paidCountMinimums", 1);
if (paidMinimums) {
  assert.ok(
    paidMinimums.every((n) => n <= 10),
    "Paid count thresholds must be at most 10",
  );
  assert.ok(
    tenantSizes.every(
      (size) => Math.floor(size / 10) * (11 - Math.max(...paidMinimums)) >= 40,
    ),
    "Each filtered tenant needs two full pages",
  );
}
const target: number | undefined = profile.targetP95ms;
assert.equal(
  requests.length,
  tenantSizes.length,
  "Provide request counts for every tenant",
);
assert.ok(
  target === undefined || (Number.isFinite(target) && target > 0),
  "Invalid targetP95ms",
);
let totalOrders = 0;
const boundaries = tenantSizes.map((size) => {
  totalOrders += size;
  return totalOrders;
});
assert.ok(totalOrders * 10 <= 2147483647, "Item IDs must fit into INT");
const tenantFor = (id: number) => boundaries.findIndex((end) => id <= end) + 1;
// Interleave tenant traffic in the configured proportions and alternate pages per tenant.
const schedule = requests
  .flatMap((count, i) =>
    Array.from({ length: count }, (_, j) => ({
      tenant: i + 1,
      second: j % 2 === 1,
      position: (j + 0.5) / count,
    })),
  )
  .sort((a, b) => a.position - b.position);
async function seed(db: DBClient) {
  await db.rawCommand(
    "CREATE TABLE orders (id INT PRIMARY KEY, tenant_id INT NOT NULL)",
  );
  await db.rawCommand(
    "CREATE TABLE items (id INT PRIMARY KEY, order_id INT NOT NULL, amount DECIMAL(12,2) NOT NULL" +
      (paidMinimums ? ", paid INT NOT NULL" : "") +
      ")",
  );
  for (let start = 1; start <= totalOrders; start += 250) {
    const ids = Array.from(
      { length: Math.min(250, totalOrders - start + 1) },
      (_, i) => start + i,
    );
    await db.rawCommand(
      "INSERT INTO orders VALUES " +
        ids.map((id) => "(" + id + "," + tenantFor(id) + ")").join(","),
    );
    await db.rawCommand(
      "INSERT INTO items VALUES " +
        ids
          .flatMap((id) =>
            Array.from(
              { length: 10 },
              (_, i) =>
                "(" +
                ((id - 1) * 10 + i + 1) +
                "," +
                id +
                "," +
                (((id * 7919) % 10000) * 10 + i) +
                (paidMinimums ? "," + Number(i <= id % 10) : "") +
                ")",
            ),
          )
          .join(","),
    );
  }
  await db.rawCommand("CREATE INDEX orders_tenant_id ON orders(tenant_id,id)");
  await db.rawCommand(
    "CREATE INDEX items_order_amount ON items(order_id,amount)",
  );
  if (paidMinimums)
    await db.rawCommand(
      "CREATE INDEX items_order_paid ON items(order_id,paid)",
    );
  if (
    paidMinimums ||
    profile.aggregatePageStrategy === aggregatePageStrategy.childIndex
  )
    await db.rawCommand(
      "CREATE INDEX items_amount_order ON items(amount,order_id)",
    );
  for (const table of ["orders", "items"])
    await db.rawCommand(
      (db.dialect === "mysql" ? "ANALYZE TABLE " : "VACUUM ANALYZE ") + table,
    );
}

async function measure(db: DBClient, minimum?: number) {
  const Item = new EntityBuilder("Item", "items", "id")
    .addColumn("id", gql.type("Int"), Number)
    .build();
  const Order = new EntityBuilder("Order", "orders", "id")
    .scope("tenant", Number, ({ ctx, field }) =>
      qe.eq(field("tenant_id"), qe.value(ctx)),
    )
    .addColumn("id", gql.type("Int"), Number)
    .addEntityField("items", Item, {
      array: true,
      condition: (o, i) => qe.eq(qe.field(o, "id"), qe.field(i, "order_id")),
    })
    .addAggregateField(
      "paidCount",
      gql.type("Int"),
      {
        relation: "items",
        op: "count",
        where: ({ field }) => qe.eq(field("paid"), qe.value(1)),
      },
      Number,
    )
    .addAggregateField(
      "maximum",
      gql.type("String"),
      { relation: "items", op: "max", column: "amount" },
      String,
    )
    .addAggregateField(
      "count",
      gql.type("Int"),
      { relation: "items", op: "count" },
      Number,
    )
    .build();
  const orders = createQueryRunner({ Order, Item }, { client: db })("Order");
  const fetchPage = (ctx: number, after?: string) =>
    orders.fetchCursorPage({
      ctx,
      limit: 20,
      target: ["id", "maximum", "count"],
      orderBy: [
        {
          field: "maximum",
          direction: "DESC",
          ...(paidMinimums && { nulls: "last" as const }),
        },
      ],
      where:
        minimum === undefined
          ? undefined
          : ({ aggregate }) =>
              qe.gte(aggregate("paidCount"), qe.value(minimum)),
      aggregatePageStrategy: profile.aggregatePageStrategy,
      after,
    });
  const cursors: string[] = [];
  for (let tenantId = 1; tenantId <= tenantSizes.length; tenantId++) {
    const statements: string[] = [];
    const explain =
      profile.explain === true &&
      tenantId === tenantSizes.indexOf(Math.max(...tenantSizes)) + 1;
    const rawQuery = db.rawQuery;
    if (explain)
      db.rawQuery = (sql, options) => {
        statements.push(sql);
        return rawQuery.call(db, sql, options);
      };
    const warmPages = async () => {
      const first = await fetchPage(tenantId);
      assert.ok(first.nextCursor);
      return { first, second: await fetchPage(tenantId, first.nextCursor) };
    };
    const { first, second } = await warmPages().finally(() => {
      if (explain) db.rawQuery = rawQuery;
    });
    if (explain) {
      assert.equal(statements.length, 2);
      for (const [index, statement] of statements.entries()) {
        const prefix =
          db.dialect === "mysql"
            ? "EXPLAIN ANALYZE "
            : "EXPLAIN (ANALYZE, BUFFERS) ";
        const rows = await db.rawQuery(prefix + statement, {
          rowsAsArray: true,
        });
        console.log(
          JSON.stringify({
            dialect: db.dialect,
            minimum,
            tenant: tenantId,
            page: index + 1,
            statement,
            plan: rows.map((r) => r[0]).join("\n"),
          }),
        );
      }
    }
    assert.ok(first.nextCursor);
    cursors.push(first.nextCursor);
    assert.equal(second.items.length, 20);
    assert.ok(
      Number(first.items.at(-1)?.maximum) >= Number(second.items[0].maximum),
    );
    const ids = new Set(first.items.map((item) => item.id));
    assert.ok(second.items.every((item) => !ids.has(item.id)));
  }
  for (const concurrency of concurrencyLevels) {
    const groupsPerTenant = paidMinimums ? 2 : 1;
    const latencies: number[][] = Array.from(
      { length: tenantSizes.length * groupsPerTenant },
      () => [],
    );
    const timings: PageSample[][] = latencies.map(() => []);
    let ticket = 0;
    const started = performance.now();
    async function worker() {
      while (ticket < schedule.length) {
        const { tenant, second } = schedule[ticket++];
        const after = second ? cursors[tenant - 1] : undefined;
        const begin = performance.now();
        const fetch = () => fetchPage(tenant, after);
        const measured = timingBreakdown ? await timePage(fetch) : undefined;
        const page = measured ? measured.result : await fetch();
        const group =
          (tenant - 1) * groupsPerTenant +
          Number(Boolean(paidMinimums) && second);
        latencies[group].push(
          measured?.sample.totalMs ?? performance.now() - begin,
        );
        if (measured) timings[group].push(measured.sample);
        assert.equal(page.items.length, 20);
        assert.ok(
          page.items.every(
            (row) =>
              tenantFor(row.id) === tenant &&
              row.count === 10 &&
              (minimum === undefined || 1 + (row.id % 10) >= minimum),
          ),
        );
      }
    }
    await Promise.all(Array.from({ length: concurrency }, worker));
    const rate = Math.round(
      (schedule.length * 1000) / (performance.now() - started),
    );
    for (const [index, values] of latencies.entries()) {
      values.sort((a, b) => a - b);
      const p95 = values[Math.ceil(values.length * 0.95) - 1];
      console.log(
        JSON.stringify({
          dialect: db.dialect,
          concurrency,
          orders: tenantSizes[Math.floor(index / groupsPerTenant)],
          ...(paidMinimums && { minimum, page: (index % 2) + 1 }),
          samples: values.length,
          p50ms: Number(values[Math.ceil(values.length * 0.5) - 1].toFixed(1)),
          p95ms: Number(p95.toFixed(1)),
          ...(target === undefined
            ? {}
            : { targetP95ms: target, passed: p95 <= target }),
          totalRequestsPerSecond: rate,
          ...(timings[index].length ? summarizePageTimes(timings[index]) : {}),
        }),
      );
    }
  }
}
const dialect = process.argv[2];
if (dialect !== "mysql" && dialect !== "postgres")
  throw new Error("Specify mysql or postgres");
const name = "kataori_tenant_bench_" + randomUUID().replaceAll("-", "");
const admin = projectTestClient(dialect);
const source = projectTestClient(dialect, name);
const db = timingBreakdown ? await observePageQueries(source) : source;
let created = false;
try {
  await admin.rawCommand("CREATE DATABASE " + name);
  created = true;
  await seed(db);
  for (const minimum of paidMinimums ?? [undefined]) await measure(db, minimum);
} finally {
  await db.release();
  try {
    if (created) await admin.rawCommand("DROP DATABASE " + name);
  } finally {
    await admin.release();
  }
}
