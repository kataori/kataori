import type { ComparisonOperators } from "../sql/expression/comparison.js";
import { nonNullable } from "../util.js";
import {
  type BetweenExpression,
  type BooleanValueExpression,
  type CaseExpression,
  type CastExpression,
  type ComparisonExpression,
  type CompoundOperator,
  type ContainType,
  type ExistsExpression,
  type Field,
  type Fn,
  type Identifier,
  type InExpression,
  type IsNullExpression,
  type Join,
  type JoinType,
  type Literal,
  type NotExpression,
  type NullSafeEqExpression,
  type ParenthesisExpression,
  type Query,
  QueryNodeKind,
  type QueryTable,
  type RawExpression,
  type Sort,
  type SortDirection,
  type TuplePredicate,
  type Value,
  type Window,
  type WindowContent,
} from "./query/query.js";

const compound = (
  expr: Array<BooleanValueExpression | undefined | null>,
  operator: CompoundOperator,
): BooleanValueExpression => {
  const active = expr.filter(nonNullable);
  if (active.length === 0)
    return conditions.eq(literal(operator === "AND" ? 1 : 0), literal(1));
  return active.reduce((acc, current) => ({
    kind: QueryNodeKind.CompoundExpr,
    left: acc,
    operator: operator,
    right: current,
  }));
};

const containsExpr =
  (isNot: boolean, type: ContainType) =>
  (left: Value, right: string): BooleanValueExpression => ({
    kind: QueryNodeKind.ContainsExpr,
    type,
    left,
    isNot,
    right,
  });

const comparison =
  (operator: ComparisonOperators) =>
  (left: Value, right: Value): ComparisonExpression => ({
    kind: QueryNodeKind.ComparisonExpr,
    left,
    operator,
    right,
  });

const and = (
  ...expr: Array<BooleanValueExpression | undefined | null>
): BooleanValueExpression => compound(expr, "AND");
const or = (
  ...expr: Array<BooleanValueExpression | undefined | null>
): BooleanValueExpression => compound(expr, "OR");

const field = (table: string, name: string, alias?: string): Field => ({
  kind: QueryNodeKind.Field,
  table,
  name: name,
  alias,
});

const fn = (fnName: string, args: Value[], alias?: string): Fn => ({
  kind: QueryNodeKind.Function,
  fnName,
  args,
  alias,
});

const window = (type: "ROWS" | "RANGE", value: WindowContent): Window => ({
  kind: QueryNodeKind.Window,
  type,
  between: false,
  value,
});

const windowBetween = (
  type: "ROWS" | "RANGE",
  start: WindowContent,
  end: WindowContent,
): Window => ({
  kind: QueryNodeKind.Window,
  type,
  between: true,
  start,
  end,
});

const paren = (expression: BooleanValueExpression): ParenthesisExpression => ({
  kind: QueryNodeKind.Parenthesis,
  expression,
});

type StrOrNum = string | number | bigint;
const In = (
  left: Value,
  right: StrOrNum[] | Query | RawExpression,
): BooleanValueExpression => {
  if (Array.isArray(right)) {
    if (right.length === 0) return conditions.eq(literal(0), literal(1));
    return {
      kind: QueryNodeKind.InExpr,
      left,
      operator: "IN",
      right: right.map(literal),
    };
  }
  return {
    kind: QueryNodeKind.InExpr,
    left,
    operator: "IN",
    query: right,
  };
};

const notIn = (
  left: Value,
  values: StrOrNum[] | Query | RawExpression,
): InExpression => ({
  kind: QueryNodeKind.InExpr,
  left,
  operator: "NOT IN",
  ...(Array.isArray(values)
    ? { right: values.map(literal) }
    : { query: values }),
});

const between = (left: Value, begin: Value, end: Value): BetweenExpression => ({
  kind: QueryNodeKind.BetweenExpr,
  left,
  begin,
  end,
});

const isNull =
  (isNot: boolean) =>
  (expr: Value): IsNullExpression => ({
    kind: QueryNodeKind.IsNullExpr,
    expr,
    isNot,
  });

const simpleWhere = (
  tableNameOrAlias: string,
  where: { [field: string]: ValueType | [ComparisonOperators, ValueType] },
  isOr = false,
) => {
  const compound = isOr ? or : and;
  return compound(
    ...Object.entries(where).map(([f, value]) => {
      const fe = field(tableNameOrAlias, f);
      const [operator, operand] = Array.isArray(value)
        ? value
        : (["=", value] as const);
      if (operand === null && (operator === "=" || operator === "<>"))
        return isNull(operator === "<>")(fe);
      return comparison(operator)(fe, literal(operand));
    }),
  );
};

const exists = (query: RawExpression | Query): ExistsExpression => ({
  kind: QueryNodeKind.Exists,
  query,
});

const raw = (sql: string): RawExpression => ({
  kind: QueryNodeKind.Raw,
  expr: sql,
});

type TupleValues<Fields extends readonly Value[]> = {
  readonly [Index in keyof Fields]: Literal["value"];
};

function tupleRow(
  fields: readonly Value[],
  values: readonly Literal["value"][],
): Value[] {
  if (fields.length !== values.length)
    throw new TypeError("Tuple values must match the number of fields");
  return values.map(literal);
}

function tupleCompare<const Fields extends readonly Value[]>(
  fields: Fields,
  operator: ComparisonOperators,
  values: TupleValues<NoInfer<Fields>>,
): TuplePredicate {
  if (!fields.length) throw new TypeError("Tuple requires at least one field");
  return {
    kind: QueryNodeKind.TupleComparison,
    left: [...fields],
    operator,
    right: tupleRow(fields, values),
  };
}

function tupleIn<const Fields extends readonly Value[]>(
  fields: Fields,
  rows: readonly TupleValues<NoInfer<Fields>>[],
): TuplePredicate {
  if (!fields.length) throw new TypeError("Tuple requires at least one field");
  return {
    kind: QueryNodeKind.TupleIn,
    left: [...fields],
    rows: rows.map((row) => tupleRow(fields, row)),
  };
}

const conditions = {
  simpleWhere,
  nullSafeEq: (left: Value, right: Value): NullSafeEqExpression => ({
    kind: QueryNodeKind.NullSafeEq,
    left,
    right,
  }),
  tupleCompare,
  tupleIn,
  not: (expression: BooleanValueExpression): NotExpression => ({
    kind: QueryNodeKind.Not,
    expression,
  }),
  like: containsExpr(false, "pattern"),
  and,
  or,
  eq: comparison("="),
  neq: comparison("<>"),
  gt: comparison(">"),
  gte: comparison(">="),
  lt: comparison("<"),
  lte: comparison("<="),
  comparison: (left: Value, operator: ComparisonOperators, right: Value) =>
    comparison(operator)(left, right),
  contains: containsExpr(false, "contains"),
  notContains: containsExpr(true, "contains"),
  startsWith: containsExpr(false, "start"),
  notStartsWith: containsExpr(true, "start"),
  endsWith: containsExpr(false, "end"),
  notEndsWith: containsExpr(true, "end"),
  in: In,
  notIn,
  between,
  isNull: isNull(false),
  isNotNull: isNull(true),
  exists,
};

const table = (name: string, joins: Join[], alias: string): QueryTable => ({
  kind: QueryNodeKind.Table,
  subquery: false,
  name,
  alias,
  joins,
});

const subQueryTable = (
  query: Query,
  joins: Join[],
  alias: string,
): QueryTable => ({
  kind: QueryNodeKind.Table,
  subquery: true,
  query,
  alias,
  joins,
});

const join = (
  table: QueryTable,
  conditions: BooleanValueExpression,
  type?: JoinType,
): Join => ({
  kind: QueryNodeKind.Join,
  type,
  table,
  conditions,
});

type ValueType = string | boolean | number | bigint | null;
const literal = (value: Literal["value"]): Literal => ({
  kind: QueryNodeKind.Literal,
  value,
});

const sort = (field: Sort["field"], direction?: SortDirection): Sort => ({
  kind: QueryNodeKind.Sort,
  field,
  direction,
});

const ident = (identifier: string): Identifier => ({
  kind: QueryNodeKind.Identifier,
  identifier,
});

export const QExpr = {
  countDistinct: (value: Value, alias?: string): Fn => ({
    ...fn("COUNT", [value], alias),
    distinct: true,
  }),
  caseWhen: (
    when: BooleanValueExpression,
    whenTrue: Value,
    otherwise?: Value,
  ): CaseExpression => ({
    kind: QueryNodeKind.Case,
    when,
    whenTrue,
    otherwise,
  }),
  cast: (value: Value, sqlType: string): CastExpression => ({
    kind: QueryNodeKind.Cast,
    value,
    sqlType,
  }),
  conditions,
  ...conditions,
  field,
  fn,
  window,
  windowBetween,
  paren,
  table,
  subQueryTable,
  join,
  value: literal,
  sort,
  order: sort,
  ident,
  id: ident,
  raw,
} as const;
