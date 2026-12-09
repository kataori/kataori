import type { Pool, PoolClient, PoolConfig, QueryResult, types } from "pg";
import { parse as parseArray } from "postgres-array";
import type { PostgresDriver } from "../../drivers.js";
import { loadDriver } from "../../loadDriver.js";
import {
  finishAndRelease,
  type TransactionOptions,
  transactionConnectionPolicy,
} from "../../managedTransaction.js";
import { createSqlGenerator, type SqlGenerator } from "../../sqlGenerator.js";
import type { SqlStatement } from "../../sqlStatement.js";
import { interruptible } from "../../transactionCancellation.js";
import {
  type CommandResponse,
  DBClient,
  type QueryOption,
  type QueryResponse,
  SQLTransaction,
} from "../dbClient.js";
import { normalizeInsertId } from "../numeric.js";

// Preserve SQL date strings without changing pg's global type parsers.
const typeOverrides = (parsers: typeof types) => ({
  getTypeParser(oid: number, format?: "text" | "binary") {
    if (format !== "binary" && oid === 20)
      return (value: string) => BigInt(value);
    if (format !== "binary" && [1700, 1082, 1114, 1184].includes(oid))
      return (value: string) => value;
    // Preserve decimal and timestamp precision inside arrays as for scalar columns.
    if (format !== "binary" && [1182, 1231, 1115, 1185].includes(oid))
      return (value: string) => parseArray(value);
    return parsers.getTypeParser(oid, format);
  },
});

function lastResult(result: QueryResult | QueryResult[]): QueryResult {
  return Array.isArray(result) ? result[result.length - 1] : result;
}
function commandResponse(result: QueryResult): CommandResponse {
  const id = result.rows[0]?.__kataori_insert_id;
  const insertId = normalizeInsertId(id);
  return {
    insertId,
    affectedRows: result.rowCount ?? 0,
    changedRows: result.command === "UPDATE" ? (result.rowCount ?? 0) : 0,
  };
}

export class PostgresClient extends DBClient {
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
    readonly poolOption: PoolConfig,
    logger?: (query: string) => void,
    private readonly driver?: PostgresDriver,
  ) {
    super(logger, createSqlGenerator("postgres"));
  }
  private getPool(): Promise<Pool> {
    if (this._released) throw new Error("Database client has been released");
    this.pool ??= (
      this.driver ? Promise.resolve(this.driver) : loadDriver("pg")
    ).then(({ Pool, types }) => {
      const pool = new Pool({
        types: typeOverrides(types),
        ...this.poolOption,
      });
      pool.on("error", () => console.error("PostgreSQL idle connection error"));
      return pool;
    });
    return this.pool;
  }
  protected async execStatement(
    statement: SqlStatement,
    kind: "query" | "command",
  ): Promise<QueryResponse | CommandResponse> {
    const result = lastResult(
      await (await this.getPool()).query(statement.text, [...statement.values]),
    );
    return kind === "command"
      ? commandResponse(result)
      : (result.rows as QueryResponse);
  }
  protected async execSql(
    sql: string,
    option?: QueryOption,
  ): Promise<QueryResponse> {
    const pool = await this.getPool();
    const result = option?.rowsAsArray
      ? await pool.query({ text: sql, rowMode: "array" })
      : await pool.query(sql);
    return lastResult(result).rows as QueryResponse;
  }
  override async rawCommand(sql: string): Promise<CommandResponse> {
    this.logger(sql);
    return commandResponse(lastResult(await (await this.getPool()).query(sql)));
  }
  async transaction(options?: TransactionOptions): Promise<SQLTransaction> {
    const policy = transactionConnectionPolicy(options);
    const signal = options?.signal;
    signal?.throwIfAborted();
    const client = await interruptible(
      this.getPool().then((pool) => {
        signal?.throwIfAborted();
        return pool.connect();
      }),
      signal,
      (c) => c.release(),
    );
    try {
      signal?.throwIfAborted();
      await interruptible(client.query("BEGIN"), signal);
      return new PostgresTransaction(client, this.logger, this.sql, policy);
    } catch (error) {
      await finishAndRelease(
        () => Promise.reject(error),
        () => client.release(true),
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
}

class PostgresTransaction extends SQLTransaction {
  override get supportsParameterizedStatements(): boolean {
    return true;
  }
  private finished = false;
  private released = false;
  constructor(
    private readonly client: PoolClient,
    logger: (query: string) => void,
    sql: SqlGenerator,
    private readonly connectionPolicy: "reuse" | "discard" = "reuse",
  ) {
    super(sql);
    this.logger = logger;
  }
  private assertActive() {
    if (this.finished) throw new Error("Transaction has already finished");
  }
  protected async execStatement(
    statement: SqlStatement,
    kind: "query" | "command",
  ): Promise<QueryResponse | CommandResponse> {
    this.assertActive();
    const result = lastResult(
      await this.client.query(statement.text, [...statement.values]),
    );
    return kind === "command"
      ? commandResponse(result)
      : (result.rows as QueryResponse);
  }
  protected async execSql(
    sql: string,
    option?: QueryOption,
  ): Promise<QueryResponse> {
    this.assertActive();
    const result = option?.rowsAsArray
      ? await this.client.query({ text: sql, rowMode: "array" })
      : await this.client.query(sql);
    return lastResult(result).rows as QueryResponse;
  }
  override async rawCommand(sql: string): Promise<CommandResponse> {
    this.assertActive();
    this.logger(sql);
    return commandResponse(lastResult(await this.client.query(sql)));
  }
  private releaseOnce(discard: boolean) {
    if (this.released) return;
    this.released = true;
    this.client.release(discard);
  }
  private async finish(command: "COMMIT" | "ROLLBACK") {
    if (this.finished) return;
    this.finished = true;
    await finishAndRelease(
      async () => {
        await this.client.query(command);
      },
      (failed) =>
        this.releaseOnce(failed || this.connectionPolicy === "discard"),
    );
  }
  override async discard(): Promise<void> {
    this.finished = true;
    this.releaseOnce(true);
  }
  commit() {
    return this.finish("COMMIT");
  }
  rollback() {
    return this.finish("ROLLBACK");
  }
}
