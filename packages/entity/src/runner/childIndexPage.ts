import {
  type BooleanValueExpression,
  QueryNodeKind as Kind,
  qe,
  type SqlGenerator,
  type SqlParameter,
} from "@kataori/db";
import type { Query } from "../types.js";
import { orderedPredicate, type SqlOrder } from "./pageCursor.js";
import { buildQuery } from "./query.js";

export type ChildIndex = { table: string; column: string; foreignKey: string };
/** A scoped, deterministic EXISTS generated for a filter-only COUNT threshold. */
export const countThresholdPredicate = Symbol("countThresholdPredicate");
const probeLimit = 512;
const probe = "__kataori_probe";
const winners = "__kataori_winners";

export function childIndexNameConflict(name: string) {
  const lower = name.toLowerCase();
  return lower === probe || lower === winners;
}

export function simpleCondition(node: BooleanValueExpression): boolean {
  const scalar = (value: { kind: Kind }) =>
    value.kind === Kind.Field || value.kind === Kind.Literal;
  switch (node.kind) {
    case Kind.Exists:
      return countThresholdPredicate in node;
    case Kind.CompoundExpr:
      return simpleCondition(node.left) && simpleCondition(node.right);
    case Kind.Parenthesis:
      return simpleCondition(node.expression);
    case Kind.ComparisonExpr:
      return scalar(node.left) && scalar(node.right);
    case Kind.IsNullExpr:
      return scalar(node.expr);
    case Kind.BetweenExpr:
      return scalar(node.left) && scalar(node.begin) && scalar(node.end);
    case Kind.InExpr:
      return scalar(node.left) && "right" in node && node.right.every(scalar);
    default:
      return false;
  }
}

/** The FK equality must hold for every matching row, even with additional child scopes. */
export function childIndexForeignKey(
  condition: BooleanValueExpression,
  parent: string,
  id: string,
  child: string,
) {
  if (!simpleCondition(condition)) return undefined;
  function find(node: BooleanValueExpression): string | undefined {
    if (node.kind === Kind.Parenthesis) return find(node.expression);
    if (node.kind === Kind.CompoundExpr && node.operator === "AND")
      return find(node.left) ?? find(node.right);
    if (
      node.kind !== Kind.ComparisonExpr ||
      node.operator !== "=" ||
      node.left.kind !== Kind.Field ||
      node.right.kind !== Kind.Field
    )
      return undefined;
    const { left, right } = node;
    if (left.table === parent && left.name === id && right.table === child)
      return right.name;
    if (right.table === parent && right.name === id && left.table === child)
      return left.name;
    return undefined;
  }
  return find(condition);
}

/** Restrict the existing page source only when the probe proves all top parents were found. */
export function childIndexSource(
  query: Query,
  sql: SqlGenerator,
  index: ChildIndex,
  order: readonly SqlOrder[],
  key: SqlParameter[] | undefined,
  limit: number,
) {
  const mysql = sql.dialect === "mysql";
  if (
    (order[0].nulls ?? (mysql ? "last" : "first")) === "first" ||
    limit > probeLimit ||
    key?.[0] === null ||
    index.table.includes(".") ||
    [query.from.tableName, query.from.alias].some(childIndexNameConflict) ||
    (query.where && !simpleCondition(query.where))
  )
    return undefined;

  const amount = sql.escapeId("__kataori_item." + index.column);
  const fk = sql.escapeId("__kataori_item." + index.foreignKey);
  const table = sql.escapeId(index.table);
  const score = order[0].expression;
  const parentId = order[1].expression;
  // MySQL assigns coercibility 5 to numeric and temporal values. A numeric JSON
  // scalar check on one probe row below excludes temporal columns. In particular,
  // ENUM/SET must never use index order to reason about a MAX of their labels.
  const boundary = key ? ` AND ${amount} <= ${sql.escape(key[0])}` : "";
  const probeSql = [
    `SELECT ${fk} AS owner_id, ${amount} AS amount FROM ${table} AS __kataori_item`,
    `WHERE ${mysql ? "COERCIBILITY(" + amount + ") = 5 AND " : ""}${amount} IS NOT NULL${boundary}`,
    `ORDER BY ${amount} DESC, ${fk} DESC LIMIT ${probeLimit}`,
  ].join(" ");

  // Use the original scoped MAX and parent predicate. A high but hidden child can
  // nominate a parent, but can never determine its returned value or position.
  const candidates = buildQuery(
    {
      ...query,
      select: [qe.raw(parentId + " AS parent_id"), qe.raw(score + " AS score")],
      where: qe.and(
        query.where,
        qe.raw(`${parentId} IN (SELECT owner_id FROM ${probe})`),
      ),
    },
    sql,
  );
  const rankedOrder = [
    { ...order[0], expression: "score" },
    { ...order[1], expression: "parent_id" },
  ];
  const seek = key
    ? " AND " + orderedPredicate(sql, rankedOrder, key).expr
    : "";
  // If the bounded scan splits a tie, the last score cannot certify a full page.
  const cutoff = `(score > (SELECT MIN(amount) FROM ${probe}) OR (SELECT COUNT(*) FROM ${probe}) < ${probeLimit})`;
  const numeric = mysql
    ? `(SELECT JSON_TYPE(JSON_EXTRACT(JSON_ARRAY(amount), '$[0]')) FROM ${probe} LIMIT 1) IN ('INTEGER','UNSIGNED INTEGER','DOUBLE','DECIMAL')`
    : `(SELECT pg_catalog.pg_typeof(amount) FROM ${probe} LIMIT 1) IN ('pg_catalog.int2'::regtype, 'pg_catalog.int4'::regtype, 'pg_catalog.int8'::regtype, 'pg_catalog.numeric'::regtype, 'pg_catalog.float4'::regtype, 'pg_catalog.float8'::regtype)`;
  const winnersSql = [
    `SELECT parent_id FROM (${candidates}${mysql ? " LIMIT 18446744073709551615" : " OFFSET 0"}) AS candidates`,
    `WHERE ${numeric} AND score IS NOT NULL AND ${cutoff}${seek}`,
    `ORDER BY score DESC, parent_id DESC LIMIT ${limit}`,
  ].join(" ");
  const count = `(SELECT COUNT(*) FROM ${winners})`;
  const branch = (predicate: string) =>
    buildQuery(
      { ...query, where: qe.and(query.where, qe.raw(predicate)) },
      sql,
    );
  const fast = branch(
    `${count} = ${limit} AND ${parentId} IN (SELECT parent_id FROM ${winners})`,
  );
  const fallback = branch(`${count} < ${limit}`);
  return `WITH ${probe} AS (${probeSql}), ${winners} AS (${winnersSql}) ${fast} UNION ALL ${fallback}`;
}
