import type { LockMode } from "@kataori/db";
import {
  createSqlGenerator,
  QExpr as qe,
  type SqlGenerator,
} from "@kataori/db";
import type { Join, Query } from "../types.js";

function joinSQL(
  { type, childAlias, childTable, condition }: Join,
  generator: SqlGenerator,
): string {
  const SqlString = generator;
  const Sql = generator.nodes;
  return `${type} JOIN ${SqlString.escapeId(childTable)} ${SqlString.escapeId(childAlias)} ON ${Sql.booleanValue(condition)}`;
}

function lockSQL(
  lock: LockMode | undefined,
  query: Query,
  generator: SqlGenerator,
): string {
  if (!lock) return "";
  return ` ${lock}${generator.dialect === "postgres" ? ` OF ${generator.escapeId(query.from.alias)}` : ""}`;
}

function fromSQL(
  { alias, tableName }: Query["from"],
  SqlString: SqlGenerator,
): string {
  if (alias === tableName) return SqlString.escapeId(alias);
  return SqlString.escapeId(tableName) + " " + SqlString.escapeId(alias);
}

export function validatePagination(query: Pick<Query, "limit" | "offset">) {
  for (const name of ["limit", "offset"] as const) {
    const value = query[name];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
      throw new Error(`${name} must be a non-negative safe integer`);
  }
  if (
    query.offset !== undefined &&
    query.offset > 0 &&
    query.limit === undefined
  )
    throw new Error("LIMIT is required to use OFFSET.");
}

export const buildQuery = (
  query: Query,
  generator = createSqlGenerator(),
  orderBy?: readonly string[],
): string => {
  validatePagination(query);
  const Sql = generator.nodes;
  const select = query.select.map(Sql.select).join(", ");
  const join = query.join.length
    ? " " + query.join.map((join) => joinSQL(join, generator)).join(" ")
    : "";
  const where = query.where ? " WHERE " + Sql.booleanValue(query.where) : "";
  const groupBy = query.groupBy
    ? " GROUP BY " + query.groupBy.cols.map(Sql.value).join(",")
    : "";
  const having = query.having
    ? " HAVING " + Sql.booleanValue(query.having)
    : "";
  const order = orderBy?.join(", ") ?? (query.sort && Sql.sorts(query.sort));
  const sort = order ? " ORDER BY " + order : "";
  const limit = query.limit !== undefined ? " LIMIT " + query.limit : "";
  const offset = query.offset ? " OFFSET " + query.offset : "";
  return (
    `SELECT ${select} FROM ${fromSQL(query.from, generator)}` +
    (query.aggregateJoins?.map((join) => " " + join.sql).join("") ?? "") +
    join +
    where +
    groupBy +
    having +
    sort +
    limit +
    offset +
    lockSQL(query.lock, query, generator)
  );
};

/** Request a common primary-key order for overlapping writes. Index scans and
 * locks already held by the transaction can still lead to a deadlock. */
export function buildWriteLockQuery(
  query: Query,
  keys: readonly string[],
  sql: SqlGenerator,
): string {
  const alias = query.from.alias;
  return buildQuery(
    {
      ...query,
      select: [qe.raw(sql.escapeId(alias) + ".*")],
      sort: keys.map((column) => qe.sort(qe.field(alias, column), "ASC")),
      lock: "FOR UPDATE",
    },
    sql,
  );
}
