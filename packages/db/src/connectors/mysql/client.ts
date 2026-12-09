import type { ConnectionOptions } from "mysql2/promise";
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

export class MysqlClient extends DBClient {
  override get supportsTransactionCancellation(): boolean {
    return true;
  }
  override get supportsTransactionConnectionPolicy(): boolean {
    return true;
  }
  override get supportsParameterizedStatements(): boolean {
    return true;
  }
  async release(): Promise<void> {
    return;
  }
  constructor(
    readonly connectionOption: ConnectionOptions,
    logger?: (query: string) => void,
    private readonly driver?: MysqlDriver,
  ) {
    super(logger);
  }

  protected async getConnection() {
    const { createConnection } = this.driver ?? (await loadDriver("mysql2"));
    return createConnection({
      dateStrings: true,
      ...mysqlNumericOptions,
      ...this.connectionOption,
    });
  }

  async transaction(options?: TransactionOptions): Promise<SQLTransaction> {
    transactionConnectionPolicy(options);
    const signal = options?.signal;
    signal?.throwIfAborted();
    const connection = await interruptible(this.getConnection(), signal, (c) =>
      c.destroy(),
    );
    try {
      signal?.throwIfAborted();
      await interruptible(connection.beginTransaction(), signal);
      return new MySqlTransaction(
        connection,
        this.sql,
        signal
          ? (discard) => (discard ? connection.destroy() : connection.end())
          : undefined,
        this.logger,
      );
    } catch (error) {
      await finishAndRelease(
        () => Promise.reject(error),
        () => (signal?.aborted ? connection.destroy() : connection.end()),
      );
      throw error;
    }
  }

  protected async execStatement(
    statement: SqlStatement,
  ): Promise<QueryResponse | CommandResponse> {
    const connection = await this.getConnection();
    try {
      return normalizeMysqlResult(
        (await connection.execute(statement.text, [...statement.values]))[0],
      );
    } finally {
      await connection.end();
    }
  }

  protected async execSql(
    sql: string,
    option?: QueryOption,
  ): Promise<QueryResponse | CommandResponse> {
    const connection = await this.getConnection();
    try {
      const r = await (option
        ? connection.query({ sql, ...option })
        : connection.query(sql));
      return normalizeMysqlResult(r[0]);
    } finally {
      await connection.end();
    }
  }
}
