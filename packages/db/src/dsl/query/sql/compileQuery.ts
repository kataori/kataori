import type { SqlGenerator } from "../../../sqlGenerator.js";
import type { SqlStatement } from "../../../sqlStatement.js";
import { createStatementContext } from "../../../statementContext.js";
import type { Query } from "../query.js";

export function compileQuery(
  query: Query,
  generator: SqlGenerator,
): SqlStatement {
  const context = createStatementContext(generator);
  return context.finish(context.query(query));
}
