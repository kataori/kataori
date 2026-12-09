import type { Pool, PoolOptions } from "mysql2/promise";
import type { MysqlDriver } from "../../drivers.js";
import { loadDriver } from "../../loadDriver.js";
import {
  finishAndRelease,
  type TransactionOptions,
  transactionConnectionPolicy,
} from "../../managedTransaction.js";
import type { SqlStatement } from "../../sqlStatement.js";
import { interruptible } from "../../transactionCancellation.js";
import {
  type CommandResponse,
  DBClient,
  type QueryOption,
  type QueryResponse,
  type SQLTransaction,
} from "../dbClient.js";
import { mysqlNumericOptions, normalizeMysqlResult } from "./numeric.js";
import { MySqlTransaction } from "./transaction.js";

export class MysqlPoolClient extends DBClient {
  override get supportsTransactionCancellation(): boolean {
    return true;
  }
  override get supportsTransactionConnectionPolicy(): boolean {
    return true;
  }
  override get supportsParameterizedStatements(): boolean {
    return true;
  }
  private pool?: Promise<Pool>;
  constructor(
    readonly poolOption: PoolOptions,
    logger?: (query: string) => void,
    private readonly driver?: MysqlDriver,
  ) {
    super(logger);
    this.release = this.release.bind(this);
  }

  private getPool(): Promise<Pool> {
    if (this._released) throw new Error("Database client has been released");
    this.pool ??= (
      this.driver ? Promise.resolve(this.driver) : loadDriver("mysql2")
    ).then(({ createPool }) =>
      createPool({
        dateStrings: true,
        ...mysqlNumericOptions,
        ...this.poolOption,
      }),
    );
    return this.pool;
  }

  async transaction(options?: TransactionOptions): Promise<SQLTransaction> {
    const policy = transactionConnectionPolicy(options);
    const signal = options?.signal;
    signal?.throwIfAborted();
    const connection = await interruptible(
      this.getPool().then((pool) => {
        signal?.throwIfAborted();
        return pool.getConnection();
      }),
      signal,
      (c) => c.release(),
    );
    try {
      signal?.throwIfAborted();
      await interruptible(connection.beginTransaction(), signal);
      return new MySqlTransaction(
        connection,
        this.sql,
        (discard) => {
          if (discard || policy === "discard") connection.destroy();
          else connection.release();
        },
        this.logger,
      );
    } catch (error) {
      await finishAndRelease(
        () => Promise.reject(error),
        () => connection.destroy(),
      );
      throw error;
    }
  }

  async release(): Promise<void> {
    if (this._released) return;
    this._released = true;
    const pool = await this.pool?.catch(() => undefined);
    await pool?.end();
  }

  protected async execStatement(
    statement: SqlStatement,
  ): Promise<QueryResponse | CommandResponse> {
    return normalizeMysqlResult(
      (
        await (
          await this.getPool()
        ).execute(statement.text, [...statement.values])
      )[0],
    );
  }

  protected async execSql(
    sql: string,
    option?: QueryOption,
  ): Promise<QueryResponse | CommandResponse> {
    const pool = await this.getPool();
    return normalizeMysqlResult(
      (await (option ? pool.query({ sql, ...option }) : pool.query(sql)))[0],
    );
  }
}
