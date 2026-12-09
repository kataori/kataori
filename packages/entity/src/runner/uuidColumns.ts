import {
  type BooleanValueExpression,
  QueryNodeKind,
  qe,
  type Sort,
  type SqlGenerator,
  type SqlParameter,
  type Value,
} from "@kataori/db";
import { decodeUuid, encodeUuid } from "@kataori/db/schema";
import type { Entity } from "../types.js";
import type { EntityWriteValues } from "../writes.js";
import {
  AggregateReference,
  bindAggregateReferences,
  type RelationExists,
  relationTarget,
} from "./relationFilters.js";

export function escapeColumn(
  sql: SqlGenerator,
  entity: Entity,
  column: string,
  value: SqlParameter,
) {
  return sql.escape(
    value != null && entity.uuidColumns?.includes(column)
      ? encodeUuid(value, sql.dialect)
      : value,
  );
}

/** Locked rows feed application checks and nested writes, which use canonical UUID strings. */
export function decodeLockedRow(
  entity: Entity,
  row: EntityWriteValues,
): EntityWriteValues {
  if (!entity.uuidColumns?.length) return row;
  const result = { ...row };
  for (const column of entity.uuidColumns) {
    if (result[column] != null) result[column] = decodeUuid(result[column]);
  }
  return result;
}

type TableBinding = { entity: Entity; alias: string };

export function uuidExpressions(
  sql: SqlGenerator,
  tables: readonly TableBinding[],
  updateTable?: string,
  bind?: (ref: AggregateReference) => Value,
) {
  const mysql = sql.dialect === "mysql";
  const uuidField = (v: Value) =>
    tables.some(
      ({ entity, alias }) =>
        (v.kind === QueryNodeKind.Field &&
          v.table === alias &&
          entity.uuidColumns?.includes(v.name)) ||
        (v.kind === QueryNodeKind.Identifier &&
          entity.uuidColumns?.some(
            (column) => v.identifier === alias + "." + column,
          )),
    );

  function value(v: Sort["field"]): Sort["field"];
  function value(v: Value): Value;
  function value(v: Value): Value {
    switch (v.kind) {
      case QueryNodeKind.Raw:
        return bind && AggregateReference.is(v) ? bind(v) : v;
      case QueryNodeKind.Case:
        return {
          ...v,
          when: condition(v.when),
          whenTrue: value(v.whenTrue),
          otherwise: v.otherwise && value(v.otherwise),
        };
      case QueryNodeKind.Function:
        return {
          ...v,
          args: v.args.map(value),
          ...(v.over &&
            bind && { over: bindAggregateReferences(v.over, bind) }),
        };
      case QueryNodeKind.Cast:
        return { ...v, value: value(v.value) };
      default:
        return v;
    }
  }
  // Convert the literal side of a comparison so UUID indexes remain usable.
  function operand(v: Value, field: Value): Value {
    return mysql &&
      v.kind === QueryNodeKind.Literal &&
      v.value !== null &&
      uuidField(field)
      ? qe.fn("UUID_TO_BIN", [qe.value(decodeUuid(v.value))])
      : value(v);
  }
  function tupleValues(fields: readonly Value[], row: Value[]): Value[] {
    return row.map((v, i) => operand(v, fields[i]));
  }
  function condition(expr: BooleanValueExpression): BooleanValueExpression {
    switch (expr.kind) {
      case QueryNodeKind.Exists: {
        if (
          !(relationTarget in expr) ||
          "kind" in expr.query ||
          !expr.query.where
        )
          return bind ? bindAggregateReferences(expr, bind) : expr;
        const { from, where } = expr.query;
        const entity = (expr as RelationExists)[relationTarget];
        const inner = uuidExpressions(
          sql,
          [
            ...tables.filter((t) => t.alias !== from.alias),
            { entity, alias: from.alias },
          ],
          updateTable,
          bind,
        );
        // DISTINCT prevents MySQL from merging a self-referencing read into the UPDATE (error 1093).
        const source =
          mysql && entity.baseTable === updateTable && !from.subquery
            ? qe.subQueryTable(
                { select: [qe.raw("DISTINCT *")], from },
                [],
                from.alias,
              )
            : from;
        return {
          ...expr,
          query: { ...expr.query, from: source, where: inner.condition(where) },
        };
      }
      case QueryNodeKind.CompoundExpr:
        return {
          ...expr,
          left: condition(expr.left),
          right: condition(expr.right),
        };
      case QueryNodeKind.TupleComparison:
        return {
          ...expr,
          left: expr.left.map(value),
          right: tupleValues(expr.left, expr.right),
        };
      case QueryNodeKind.TupleIn:
        return {
          ...expr,
          left: expr.left.map(value),
          rows: expr.rows.map((row) => tupleValues(expr.left, row)),
        };
      case QueryNodeKind.Not:
      case QueryNodeKind.Parenthesis:
        return { ...expr, expression: condition(expr.expression) };
      case QueryNodeKind.NullSafeEq:
      case QueryNodeKind.ComparisonExpr:
        return {
          ...expr,
          left: operand(expr.left, expr.right),
          right: operand(expr.right, expr.left),
        };
      case QueryNodeKind.ContainsExpr: {
        const left = value(expr.left);
        return {
          ...expr,
          left: uuidField(left)
            ? mysql
              ? qe.fn("BIN_TO_UUID", [left])
              : qe.cast(left, "text")
            : left,
        };
      }
      case QueryNodeKind.InExpr:
        return "right" in expr
          ? {
              ...expr,
              left: value(expr.left),
              right: expr.right.map((v) => operand(v, expr.left)),
            }
          : {
              ...expr,
              left: value(expr.left),
              query: bind
                ? bindAggregateReferences(expr.query, bind)
                : expr.query,
            };
      case QueryNodeKind.BetweenExpr:
        return {
          ...expr,
          left: value(expr.left),
          begin: operand(expr.begin, expr.left),
          end: operand(expr.end, expr.left),
        };
      case QueryNodeKind.IsNullExpr:
        return { ...expr, expr: value(expr.expr) };
      default:
        return expr;
    }
  }
  return { value, condition };
}

export function uuidPredicate(
  sql: SqlGenerator,
  condition: BooleanValueExpression,
  tables: readonly TableBinding[],
) {
  return uuidExpressions(sql, tables).condition(condition);
}
