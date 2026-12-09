import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { loadDriver } from "@kataori/db/internal/loadDriver";
import { MysqlPoolClient } from "@kataori/db/mysql";
import { PostgresClient } from "@kataori/db/postgres";

type Checkout = {
  count: number;
  grantedAt: number;
  acquireMs: number;
  queryCount: number;
  sqlMs: number;
};
const activePage = new AsyncLocalStorage<Checkout>();

// A queue can invoke its callback from a different request's async context.
// Capture the original request when the driver asks for the connection.
function observeGrant<Args extends unknown[]>(
  callback: (...args: Args) => void,
) {
  const page = activePage.getStore();
  if (!page) return callback;
  const requested = performance.now();
  return (...args: Args) => {
    page.count++;
    page.grantedAt = performance.now();
    page.acquireMs = page.grantedAt - requested;
    callback(...args);
  };
}

async function observedClient(source: MysqlPoolClient | PostgresClient) {
  if (source instanceof PostgresClient) {
    const pg = await loadDriver("pg");
    type Connect = InstanceType<typeof pg.Pool>["connect"];
    type Callback = Parameters<Connect>[0];
    class TimedPool extends pg.Pool {
      override connect(): Promise<NonNullable<Parameters<Callback>[1]>>;
      override connect(callback: Callback): void;
      override connect(callback?: Callback) {
        if (callback) return super.connect(observeGrant(callback));
        return super.connect();
      }
    }
    return new PostgresClient(source.poolOption, undefined, {
      Pool: TimedPool,
      types: pg.types,
    });
  }
  const mysql = await loadDriver("mysql2");
  return new MysqlPoolClient(source.poolOption, undefined, {
    createConnection: mysql.createConnection,
    createPool(options) {
      const pool = mysql.createPool(
        typeof options === "string" ? { uri: options } : options,
      );
      const checkout = pool.pool.getConnection.bind(pool.pool);
      pool.pool.getConnection = (callback) => checkout(observeGrant(callback));
      return pool;
    },
  });
}

export async function observePageQueries(
  source: MysqlPoolClient | PostgresClient,
) {
  const db = await observedClient(source);
  const rawQuery = db.rawQuery.bind(db);
  db.rawQuery = async (...args) => {
    const page = activePage.getStore();
    const rows = await rawQuery(...args);
    if (page) {
      page.queryCount++;
      page.sqlMs = performance.now() - page.grantedAt;
    }
    return rows;
  };
  return db;
}

export type PageSample = { totalMs: number; acquireMs: number; sqlMs: number };

export async function timePage<T>(fetch: () => Promise<T>) {
  const page: Checkout = {
    count: 0,
    grantedAt: 0,
    acquireMs: 0,
    queryCount: 0,
    sqlMs: 0,
  };
  const begin = performance.now();
  const result = await activePage.run(page, fetch);
  const totalMs = performance.now() - begin;
  // This aggregate page must use exactly one query and one pool checkout.
  assert.equal(page.queryCount, 1);
  assert.equal(page.count, 1);
  assert.ok(page.acquireMs + page.sqlMs <= totalMs);
  return {
    result,
    sample: { totalMs, acquireMs: page.acquireMs, sqlMs: page.sqlMs },
  };
}

export function summarizePageTimes(samples: PageSample[]) {
  const round = (ms: number) => Number(ms.toFixed(1));
  const p95 = (values: number[]) =>
    round(values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]);
  // Use paired observations from slow pages so the components sum to their total.
  const tail = [...samples]
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, Math.ceil(samples.length * 0.05));
  const totalMs = tail.reduce((sum, page) => sum + page.totalMs, 0);
  const acquireMs = tail.reduce((sum, page) => sum + page.acquireMs, 0);
  const sqlMs = tail.reduce((sum, page) => sum + page.sqlMs, 0);
  return {
    poolAcquireP95ms: p95(samples.map((page) => page.acquireMs)),
    sqlRoundTripP95ms: p95(samples.map((page) => page.sqlMs)),
    slowest5pct: {
      samples: tail.length,
      poolAcquirePct: round((100 * acquireMs) / totalMs),
      sqlRoundTripPct: round((100 * sqlMs) / totalMs),
    },
  };
}
