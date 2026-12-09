import { qe, type SqlGenerator, type SqlParameter } from "@kataori/db";
import type { Entity, Query } from "../types.js";
import { buildQuery } from "./query.js";
import { escapeColumn } from "./uuidColumns.js";

export type LookupEntry = {
  key: [string, SqlParameter][];
  positions: number[];
};

/** Preserve literal equality for untyped keys, including DB collation and decimal scale. */
export function lookupSlots(
  entity: Entity,
  entries: LookupEntry[],
  sql: SqlGenerator,
) {
  const mysql = sql.dialect === "mysql";
  const columns = entity.idColumns;
  const names = columns.map((_, i) => "k" + i);
  const table = sql.escapeId(entity.baseTable);
  // PostgreSQL needs a target type for quoted literals in VALUES. A zero-row
  // scalar subquery supplies the physical column type and collation without I/O.
  const pgText = columns.map(
    (_, i) =>
      !mysql && entries.every(({ key }) => typeof key[i][1] === "string"),
  );
  // BIGINT and DECIMAL are validated as exact strings. Preserve numeric
  // equality in MySQL, which also considers the type of the derived column.
  const numericTypes = columns.map((column) => {
    const definition = entity.primaryKeyColumns?.[column];
    if (!mysql) return undefined;
    if (definition?.kind === "bigint")
      return definition.unsigned ? "UNSIGNED" : "SIGNED";
    if (definition?.kind !== "decimal") return undefined;
    const { precision, scale } = definition;
    if (
      precision === undefined ||
      scale === undefined ||
      !Number.isInteger(precision) ||
      !Number.isInteger(scale) ||
      precision < 1 ||
      precision > 65 ||
      scale < 0 ||
      scale > Math.min(precision, 30)
    )
      return undefined;
    return `DECIMAL(${precision},${scale})`;
  });
  const direct = columns.every((column, i) => {
    if (entity.uuidColumns?.includes(column) || pgText[i] || numericTypes[i])
      return true;
    return (
      (!mysql || entity.integerKeyColumns?.includes(column)) &&
      entries.every(
        ({ key }) =>
          typeof key[i][1] === "bigint" || Number.isSafeInteger(key[i][1]),
      )
    );
  });
  if (direct) {
    const rows = entries.map(({ key }, slot) => {
      const values = key.map(([column, value], i) => {
        const literal = escapeColumn(sql, entity, column, value);
        if (numericTypes[i]) return `CAST(${literal} AS ${numericTypes[i]})`;
        if (pgText[i] && !entity.uuidColumns?.includes(column) && slot === 0)
          return `COALESCE(${literal}, (SELECT ${sql.escapeId(column)} FROM ${table} WHERE FALSE))`;
        return !mysql && entity.uuidColumns?.includes(column)
          ? literal + "::uuid"
          : literal;
      });
      return (mysql ? "ROW(" : "(") + [slot, ...values].join(", ") + ")";
    });
    return `(VALUES ${rows.join(", ")}) AS request(slot, ${names.join(", ")})`;
  }
  // The DB resolves each input against physical key columns before hydration.
  // This preserves all matches even if distinct literals compare equal in SQL.
  const ids = columns
    .map((column, i) => sql.escapeId(column) + " AS " + names[i])
    .join(", ");
  const probes = entries.map(({ key }, slot) => {
    const match = key
      .map(
        ([column, value]) =>
          sql.escapeId(column) +
          " = " +
          escapeColumn(sql, entity, column, value),
      )
      .join(" AND ");
    return `SELECT ${slot} AS slot, ${ids} FROM ${table} WHERE ${match}`;
  });
  return "(" + probes.join(" UNION ALL ") + ") AS request";
}

/** Keep scopes inside the joined projection so a filtered parent leaves a null slot. */
export function slotQuery(
  source: string,
  branch: Query,
  indexes: number[],
  keyIndexes: number[],
  sql: SqlGenerator,
) {
  const sort = (branch.sort ?? []).map((term, i) =>
    qe.raw(sql.nodes.select(term.field) + " AS s" + i),
  );
  const inner = buildQuery(
    { ...branch, select: [...branch.select, ...sort], sort: undefined },
    sql,
  );
  const matches = keyIndexes
    .map((index, i) => `found.c${index} = request.k${i}`)
    .join(" AND ");
  const columns = [...indexes.map((i) => "found.c" + i), "request.slot"].join(
    ", ",
  );
  const order = ["request.slot", ...sort.map((_, i) => "found.s" + i)].join(
    ", ",
  );
  return `SELECT ${columns} FROM ${source} LEFT JOIN (${inner}) AS found ON ${matches} ORDER BY ${order}`;
}
