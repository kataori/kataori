import { AsyncLocalStorage } from "node:async_hooks";
import type {
  DBClient,
  ManagedTransactionOptions,
  SQLExecutor,
  TransactionExecutor,
} from "@kataori/db";

export type ClientSource =
  | SQLExecutor
  | (() => SQLExecutor | Promise<SQLExecutor>);
export type AppTransactionOptions = ManagedTransactionOptions & {
  client?: ClientSource;
};
type Lifetime = { closed: boolean; parent?: Lifetime };
type TransactionState = {
  closed: boolean;
  executor: TransactionExecutor;
  pending: Set<Promise<void>>;
  failure?: { error: unknown };
};
type Store<Context> = {
  ctx: Context;
  lifetime: Lifetime;
  transaction?: TransactionState;
};

/** App-local propagation. Database lifecycle remains owned by withTransaction. */
export class ExecutionScope<Context> {
  private readonly storage = new AsyncLocalStorage<Store<Context>>();

  constructor(
    private readonly parse?: (value: unknown) => Context,
    private readonly source: ClientSource = missingClient,
  ) {}

  current() {
    const store = this.storage.getStore();
    for (let lifetime = store?.lifetime; lifetime; lifetime = lifetime.parent)
      if (lifetime.closed)
        throw new Error("Execution scope has already finished");
    if (store?.transaction?.closed)
      throw new Error("Transaction scope has already finished");
    return store;
  }

  require() {
    const store = this.current();
    if (!store)
      throw new Error(
        "No execution context; use app.run(ctx, callback) or pass ctx explicitly to the runner",
      );
    return store;
  }

  async run<T>(
    value: unknown,
    callback: (ctx: Context) => T | Promise<T>,
    inheritContext = false,
  ): Promise<T> {
    const parent = this.current();
    const ctx =
      parent &&
      ((inheritContext && value === undefined) || value === parent.ctx)
        ? parent.ctx
        : this.parse
          ? this.parse(value)
          : (value as Context);
    return this.runWithContext(ctx, callback, parent);
  }

  /** Iterate using the subscriber's parsed context, independently of callers and transactions. */
  subscriptionStream<T>(
    source: AsyncIterable<T>,
    ctx: Context,
  ): AsyncIterableIterator<T> {
    const iterator = source[Symbol.asyncIterator]();
    return {
      [Symbol.asyncIterator]() {
        return this;
      },
      next: () => this.runWithContext(ctx, () => iterator.next()),
      ...(iterator.return && {
        return: (value?: unknown) =>
          this.runWithContext(ctx, () => iterator.return!(value)),
      }),
      ...(iterator.throw && {
        throw: (error?: unknown) =>
          this.runWithContext(ctx, () => iterator.throw!(error)),
      }),
    };
  }

  private runWithContext<T>(
    ctx: Context,
    callback: (ctx: Context) => T | Promise<T>,
    parent?: Store<Context>,
  ): Promise<T> {
    const lifetime: Lifetime = { closed: false, parent: parent?.lifetime };
    return this.storage.run(
      { ctx, lifetime, transaction: parent?.transaction },
      async () => {
        try {
          return await callback(ctx);
        } finally {
          lifetime.closed = true;
        }
      },
    );
  }

  async client(override?: ClientSource): Promise<SQLExecutor> {
    const store = this.current();
    const source = override ?? store?.transaction?.executor ?? this.source;
    const client = typeof source === "function" ? await source() : source;
    this.current(); // A deferred factory must not escape a finished scope.
    return client;
  }

  track<T>(callback: () => Promise<T>): Promise<T> {
    let store: Store<Context> | undefined;
    try {
      store = this.current();
    } catch (error) {
      return Promise.reject(error);
    }
    const transaction = store?.transaction;
    if (transaction?.failure) return Promise.reject(transaction.failure.error);
    let result: Promise<T>;
    try {
      result = callback();
    } catch (error) {
      result = Promise.reject(error);
    }
    if (transaction) {
      const observed = result.then(
        () => {
          transaction.pending.delete(observed);
        },
        (error) => {
          transaction.failure ??= { error };
          transaction.pending.delete(observed);
        },
      );
      transaction.pending.add(observed);
    }
    return result;
  }

  async transaction<T>(
    callback: (tx: TransactionExecutor) => T | Promise<T>,
    options?: AppTransactionOptions,
  ): Promise<T> {
    const store = this.require();
    if (store.transaction)
      throw new Error("Nested transactions are not supported");
    const client = await this.client(options?.client);
    if (
      !("withTransaction" in client) ||
      typeof client.withTransaction !== "function"
    )
      throw new Error("The selected client does not support withTransaction");
    const manager = client as SQLExecutor & Pick<DBClient, "withTransaction">;
    return manager.withTransaction(
      async (executor) => {
        this.current();
        const transaction: TransactionState = {
          executor,
          closed: false,
          pending: new Set(),
        };
        return this.storage.run({ ...store, transaction }, async () => {
          let result: T | undefined;
          let failure: { error: unknown } | undefined;
          try {
            result = await callback(executor);
            this.current();
          } catch (error) {
            failure = { error };
          }
          transaction.closed = true;
          if (transaction.pending.size)
            failure ??= {
              error: new Error(
                "Transaction callback finished with pending operations; await every operation",
              ),
            };
          await Promise.all([...transaction.pending]);
          failure ??= transaction.failure;
          if (failure) throw failure.error;
          return result as T;
        });
      },
      options === undefined
        ? undefined
        : {
            connection: options.connection,
            timeoutMs: options.timeoutMs,
            acquireTimeoutMs: options.acquireTimeoutMs,
            signal: options.signal,
          },
    );
  }
}

/** Schema-only construction is allowed; database operations require an injected client. */
export function missingClient(): never {
  throw new Error(
    "No database client configured; pass client to createKataori/createQueryRunner or use withClient",
  );
}
