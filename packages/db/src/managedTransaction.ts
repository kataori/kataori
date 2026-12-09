import type {
  DBClient,
  QueryOption,
  SQLClient,
  SQLExecutor,
  SQLTransaction,
} from "./connectors/dbClient.js";
import { snapshotStatement } from "./sqlStatement.js";
import {
  interruptible,
  type TransactionDeadlines,
  type TransactionInterruptedError,
  transactionDeadline,
} from "./transactionCancellation.js";

export { TransactionInterruptedError } from "./transactionCancellation.js";

export interface TransactionOptions {
  /** Discard after COMMIT/ROLLBACK when the callback changes session state. */
  readonly connection?: "reuse" | "discard";
  /** Cancel acquisition and BEGIN. withTransaction also observes this signal until completion. */
  readonly signal?: AbortSignal;
}

const rollbackGraceMs = 1000;

export type ManagedTransactionOptions = TransactionOptions &
  TransactionDeadlines;

/** SQL-only view: transaction completion belongs to withTransaction. */
export type TransactionExecutor = Pick<
  SQLClient,
  | "sql"
  | "dialect"
  | "supportsParameterizedStatements"
  | "rawQuery"
  | "rawCommand"
  | "executeQuery"
  | "executeCommand"
  | "query"
  | "command"
>;

// Shared across the package's ESM/CJS entry points, without a global connection store.
const operationKey = Symbol.for("kataori.transaction.operation");
type OperationTracker = <T>(callback: () => Promise<T>) => Promise<T>;
export function isManagedTransactionExecutor(client: SQLExecutor): boolean {
  return (
    typeof (client as unknown as Record<symbol, unknown>)[operationKey] ===
    "function"
  );
}

/** Include decoding and multi-statement operations in transaction failure/lifetime tracking. */
export function trackTransactionOperation<T>(
  client: SQLExecutor,
  callback: () => Promise<T>,
): Promise<T> {
  const track = (client as unknown as Record<symbol, OperationTracker>)[
    operationKey
  ];
  if (!track) throw new Error("A managed transaction executor is required");
  return track(callback);
}

export class TransactionCommitError extends Error {
  constructor(cause: unknown) {
    super(
      "Transaction commit failed; the database outcome may be unknown. Do not retry automatically.",
      { cause },
    );
    this.name = "TransactionCommitError";
  }
}

export function transactionConnectionPolicy(
  options?: TransactionOptions,
): "reuse" | "discard" {
  if (
    options !== undefined &&
    (!options || typeof options !== "object" || Array.isArray(options))
  )
    throw new Error("Invalid transaction options");
  const policy =
    options?.connection === undefined ? "reuse" : options.connection;
  if (policy !== "reuse" && policy !== "discard")
    throw new Error("Invalid transaction option: connection");
  return policy;
}

/** Keep both the primary operation failure and any cleanup failure. */
export async function finishAndRelease(
  action: () => Promise<void>,
  release: (failed: boolean) => void | Promise<void>,
): Promise<void> {
  let failure: { error: unknown } | undefined;
  try {
    await action();
  } catch (error) {
    failure = { error };
  }
  try {
    await release(!!failure);
  } catch (error) {
    if (failure)
      throw new AggregateError(
        [failure.error, error],
        "Transaction completion and connection cleanup failed",
        { cause: failure.error },
      );
    throw error;
  }
  if (failure) throw failure.error;
}

function transactionScope(transaction: SQLTransaction, check?: () => void) {
  let closed = false;
  let failure: { error: unknown } | undefined;
  const pending = new Set<Promise<void>>();
  let tail = Promise.resolve();
  let activeSql: Promise<unknown> | undefined;
  function observe<T>(operation: Promise<T>) {
    const observed = operation.then(
      () => {
        pending.delete(observed);
      },
      (error) => {
        if (!closed || pending.has(observed)) failure ??= { error };
        pending.delete(observed);
      },
    );
    pending.add(observed);
    return observed;
  }
  const track: OperationTracker = (callback) => {
    let operation: ReturnType<typeof callback>;
    try {
      check?.();
      if (closed) throw new Error("Transaction callback has already finished");
      if (failure) throw failure.error;
      operation = callback();
    } catch (error) {
      operation = Promise.reject(error);
    }
    observe(operation);
    return operation;
  };
  function invoke<T>(prepare: () => () => Promise<T>): Promise<T> {
    let operation: Promise<T>;
    try {
      check?.();
      if (closed) throw new Error("Transaction callback has already finished");
      if (failure) throw failure.error;
      const run = prepare();
      operation = tail.then(() => {
        check?.();
        if (failure) throw failure.error;
        const sql = run();
        if (check)
          activeSql = sql.then(
            () => {},
            () => {},
          );
        return sql;
      });
    } catch (error) {
      operation = Promise.reject(error);
    }
    tail = observe(operation);
    return operation;
  }
  const executor: TransactionExecutor = Object.freeze({
    [operationKey]: track,
    sql: transaction.sql,
    dialect: transaction.dialect,
    supportsParameterizedStatements:
      transaction.supportsParameterizedStatements,
    rawQuery: (text: string, option?: QueryOption) =>
      invoke(() => {
        const snapshot = option ? { ...option } : undefined;
        return () =>
          snapshot
            ? transaction.rawQuery(text, snapshot)
            : transaction.rawQuery(text);
      }),
    rawCommand: (text: string) =>
      invoke(() => () => transaction.rawCommand(text)),
    executeQuery: (statement: Parameters<SQLClient["executeQuery"]>[0]) =>
      invoke(() => {
        const snapshot = snapshotStatement(statement);
        return () => transaction.executeQuery(snapshot);
      }),
    executeCommand: (statement: Parameters<SQLClient["executeCommand"]>[0]) =>
      invoke(() => {
        const snapshot = snapshotStatement(statement);
        return () => transaction.executeCommand(snapshot);
      }),
    query: (...args: Parameters<SQLClient["query"]>) =>
      invoke(() => {
        const text = transaction.sql.format(...args);
        return () => transaction.rawQuery(text);
      }),
    command: (...args: Parameters<SQLClient["command"]>) =>
      invoke(() => {
        const text = transaction.sql.format(...args);
        return () => transaction.rawCommand(text);
      }),
  });
  return {
    executor,
    async drainSql() {
      // JavaScript callbacks may outlive cancellation. Only dispatched SQL owns the connection.
      await activeSql;
    },
    async close() {
      closed = true;
      if (pending.size > 0)
        failure ??= {
          error: new Error(
            "Transaction callback finished with pending SQL; await every operation",
          ),
        };
      // Never return a connection while SQL submitted by the callback is pending.
      await Promise.all([...pending]);
      return failure;
    },
  };
}

/** Run database assertions on one connection and roll back even after success. */
export function withTestTransaction<T>(
  client: DBClient,
  callback: (transaction: TransactionExecutor) => Promise<T>,
): Promise<T> {
  return managedTransaction(client, callback, undefined, true);
}

export function runManagedTransaction<T>(
  client: DBClient,
  callback: (transaction: TransactionExecutor) => Promise<T>,
  options?: ManagedTransactionOptions,
): Promise<T> {
  return managedTransaction(client, callback, options, false);
}

async function managedTransaction<T>(
  client: DBClient,
  callback: (transaction: TransactionExecutor) => Promise<T>,
  options: ManagedTransactionOptions | undefined,
  rollbackOnSuccess: boolean,
): Promise<T> {
  const connection = transactionConnectionPolicy(options);
  if (typeof callback !== "function")
    throw new Error("Transaction callback must be a function");
  if (connection === "discard" && !client.supportsTransactionConnectionPolicy)
    throw new Error(
      "This database client does not support transaction connection discard policy",
    );
  const deadline = transactionDeadline(options);
  if (!deadline) {
    const transaction = await (connection === "discard"
      ? client.transaction({ connection })
      : client.transaction());
    return completeTransaction(
      transactionScope(transaction),
      callback,
      transaction,
      rollbackOnSuccess,
    );
  }
  const { signal } = deadline;
  try {
    if (!client.supportsTransactionCancellation)
      throw new Error(
        "This database client does not support transaction cancellation",
      );
    let transaction: SQLTransaction;
    try {
      signal.throwIfAborted();
      transaction = await client.transaction({ connection, signal });
      deadline.acquired();
      if (signal.aborted) {
        await transaction.discard();
        throw signal.reason;
      }
    } catch (error) {
      if (!signal.aborted) throw error;
      const interruption = deadline.error("acquire", "notStarted");
      if (Object.is(error, signal.reason)) throw interruption;
      throw new AggregateError(
        [interruption, error],
        "Transaction acquisition interrupted",
        { cause: interruption },
      );
    }
    const scope = transactionScope(transaction, deadline.check);
    let phase: "execute" | "commit" = "execute";
    let abandoned = false;
    let rollback: Promise<void> | undefined;
    const rollbackOnce = () => {
      if (abandoned) throw new Error("Transaction connection was discarded");
      rollback ??= transaction.rollback();
      return rollback;
    };
    const lifecycle = {
      commit() {
        phase = "commit";
        return transaction.commit();
      },
      rollback: rollbackOnce,
      discard: () => transaction.discard(),
    };
    try {
      const work = completeTransaction(
        scope,
        callback,
        lifecycle,
        rollbackOnSuccess,
        deadline.check,
      );
      return await interruptible(work, signal);
    } catch (error) {
      if (!signal.aborted || !Object.is(error, signal.reason)) throw error;
      // COMMIT may already be durable. Never issue ROLLBACK on that session.
      let outcome: TransactionInterruptedError["outcome"] = "unknown";
      if (phase === "execute") {
        const cleanup = scope.drainSql().then(rollbackOnce);
        const grace = new AbortController();
        const timer = setTimeout(() => grace.abort(), rollbackGraceMs);
        try {
          await interruptible(cleanup, grace.signal);
          outcome = "rolledBack";
        } catch {
          abandoned = true;
        } finally {
          clearTimeout(timer);
        }
      }
      const interruption = deadline.error(phase, outcome);
      if (outcome === "unknown") {
        try {
          await transaction.discard();
        } catch (cleanupError) {
          throw new AggregateError(
            [interruption, cleanupError],
            "Transaction interruption and discard failed",
            { cause: interruption },
          );
        }
      }
      throw interruption;
    }
  } finally {
    deadline.close();
  }
}

async function completeTransaction<T>(
  scope: ReturnType<typeof transactionScope>,
  callback: (executor: TransactionExecutor) => Promise<T>,
  transaction: Pick<SQLTransaction, "commit" | "rollback" | "discard">,
  rollbackOnSuccess: boolean,
  check?: () => void,
): Promise<T> {
  check?.();
  let result: T | undefined;
  let failure: { error: unknown } | undefined;
  try {
    result = await callback(scope.executor);
  } catch (error) {
    failure = { error };
  }
  check?.();
  const sqlFailure = await scope.close();
  check?.();
  failure ??= sqlFailure;
  if (failure || rollbackOnSuccess) {
    const errors: unknown[] = failure ? [failure.error] : [];
    try {
      await transaction.rollback();
    } catch (error) {
      errors.push(error);
      try {
        await transaction.discard();
      } catch (discardError) {
        errors.push(discardError);
      }
    }
    if (errors.length > 1)
      throw new AggregateError(
        errors,
        "Transaction callback and cleanup failed",
        { cause: errors[0] },
      );
    if (errors.length) throw errors[0];
    return result as T;
  }
  try {
    await transaction.commit();
  } catch (error) {
    const commitError = new TransactionCommitError(error);
    try {
      await transaction.discard();
    } catch (discardError) {
      throw new AggregateError(
        [commitError, discardError],
        "Transaction commit and cleanup failed",
        { cause: commitError },
      );
    }
    throw commitError;
  }
  return result as T;
}
