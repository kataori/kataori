import { qe, type SqlGenerator, type SqlParameter } from "@kataori/db";
import type { Query } from "../types.js";
import { type ChildIndex, childIndexSource } from "./childIndexPage.js";
import { orderedPredicate, orderTerm, type SqlOrder } from "./pageCursor.js";
import { buildQuery } from "./query.js";

/** Project each SQL value once, then seek and sort using the derived columns. */
export function aggregateCursorPage(
  query: Query & { limit: number },
  sql: SqlGenerator,
  order: readonly SqlOrder[],
  key: SqlParameter[] | undefined,
  display: ReadonlySet<string>,
  idColumns: readonly string[],
  childIndex?: ChildIndex,
) {
  // A filtered aggregate is already available on the page source; carry it through the projection.
  const shared = new Set(query.aggregateJoins?.map((join) => join.value));
  display = new Set([...display].filter((expr) => !shared.has(expr)));
  const expressions = new Map<string, string>();
  const column = (expression: string) => {
    let name = expressions.get(expression);
    if (name === undefined) {
      name = sql.escapeId("c" + expressions.size);
      expressions.set(expression, name);
    }
    return name;
  };
  const selected = query.select.map(sql.nodes.select);
  for (const expression of selected) {
    if (!display.has(expression)) column(expression);
  }
  const projectedOrder = order.map((term) => ({
    ...term,
    expression: column(term.expression),
  }));
  const keys = idColumns.map((name) => {
    const id = sql.escapeId(query.from.alias + "." + name);
    return { id, projected: column(id) };
  });
  const sourceQuery = {
    ...query,
    select: Array.from(expressions.keys(), qe.raw),
    limit: undefined,
    sort: undefined,
  };
  const source =
    (childIndex &&
      childIndexSource(
        sourceQuery,
        sql,
        childIndex,
        order,
        key,
        query.limit,
      )) ??
    buildQuery(sourceQuery, sql);
  // Keep the optimizer from folding the projection into the outer query and
  // substituting the correlated subquery at every use of its column.
  const barrier =
    sql.dialect === "postgres" ? " OFFSET 0" : " LIMIT 18446744073709551615";
  const from = `(${source}${barrier}) AS ${sql.escapeId("__v2_page")} (${[...expressions.values()].join(", ")})`;
  const where = key
    ? " WHERE " + orderedPredicate(sql, projectedOrder, key).expr
    : "";
  const sort = projectedOrder.map((term) => orderTerm(sql, term));
  const suffix = ` FROM ${from}${where} ORDER BY ${sort.join(", ")} LIMIT ${query.limit}`;
  const orderColumns = projectedOrder.map((term) => term.expression);
  if (!display.size) {
    return (
      "SELECT " + [...selected.map(column), ...orderColumns].join(", ") + suffix
    );
  }

  // Rank only the bounded page, including the single lookahead row.
  const limited = "SELECT *" + suffix;
  const position = sql.escapeId("__v2_position");
  const ranked = `SELECT __v2_keys.*, ROW_NUMBER() OVER (ORDER BY ${sort.join(", ")}) AS ${position} FROM (${limited}) __v2_keys`;
  const page = sql.escapeId(
    query.from.alias.toLowerCase() === "__v2_result"
      ? "__v2_result_"
      : "__v2_result",
  );
  const ref = (name: string) => page + "." + name;
  const projection = selected.map((expr) =>
    display.has(expr)
      ? `CASE WHEN ${ref(position)} < ${query.limit} THEN ${expr} END`
      : ref(column(expr)),
  );
  projection.push(...orderColumns.map(ref));
  // Rebind the original parent alias so even custom relation conditions can
  // refer to parent columns that are absent from the public selection.
  const root =
    sql.escapeId(query.from.tableName) + " " + sql.escapeId(query.from.alias);
  const match = keys.map(({ id, projected }) => {
    const value = ref(projected);
    if (keys.length === 1) return id + " = " + value;
    // A composite entity identity may contain a NULL component.
    return sql.dialect === "mysql"
      ? `${id} <=> ${value}`
      : `(${id} = ${value} OR (${id} IS NULL AND ${value} IS NULL))`;
  });
  return `SELECT ${projection.join(", ")} FROM (${ranked}) ${page} JOIN ${root} ON ${match.join(" AND ")} ORDER BY ${ref(position)}`;
}
