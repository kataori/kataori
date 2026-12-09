import type { Connection } from "mysql2/promise";
import { finishAndRelease } from "../../managedTransaction.js";
import { createSqlGenerator, type SqlGenerator } from "../../sqlGenerator.js";
import type { SqlStatement } from "../../sqlStatement.js";
import {
  type CommandResponse,
  type QueryOption,
  type QueryResponse,
  SQLTransaction,
} from "../dbClient.js";
import { normalizeMysqlResult } from "./numeric.js";

export class MySqlTransaction extends SQLTransaction {
  override get supportsParameterizedStatements(): boolean {
    return true;
  }
  private finished = false;
  private released = false;
  constructor(
    private connection: Connection,
    sql: SqlGenerator = createSqlGenerator("mysql"),
    private readonly releaseConnection: (
      discard: boolean,
    ) => void | Promise<void> = () => connection.end(),
    logger?: (query: string) => void,
  ) {
    super(sql);
    if (logger) this.logger = logger;
  }

  private assertActive() {
    if (this.finished) throw new Error("Transaction has already finished");
  }

  private async releaseOnce(discard: boolean) {
    if (this.released) return;
    this.released = true;
    await this.releaseConnection(discard);
  }

  private async finish(action: "commit" | "rollback"): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    await finishAndRelease(
      () => this.connection[action](),
      (failed) => this.releaseOnce(failed),
    );
  }

  commit(): Promise<void> {
    return this.finish("commit");
  }

  rollback(): Promise<void> {
    return this.finish("rollback");
  }

  override async discard(): Promise<void> {
    this.finished = true;
    await this.releaseOnce(true);
  }

  protected async execStatement(
    statement: SqlStatement,
  ): Promise<QueryResponse | CommandResponse> {
    this.assertActive();
    return normalizeMysqlResult(
      (await this.connection.execute(statement.text, [...statement.values]))[0],
    );
  }

  protected async execSql(
    sql: string,
    option?: QueryOption,
  ): Promise<QueryResponse | CommandResponse> {
    this.assertActive();
    return normalizeMysqlResult(
      (
        await (option
          ? this.connection.query({ sql, ...option })
          : this.connection.query(sql))
      )[0],
    );
  }
}
