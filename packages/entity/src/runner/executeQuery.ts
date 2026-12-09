import type {
  BooleanValueExpression,
  SQLExecutor,
  SqlGenerator,
  SqlParameter,
} from "@kataori/db";
import { QueryNodeKind, QExpr as qe } from "@kataori/db";
import type { Query } from "../types.js";
import { aggregateCursorPage } from "./aggregateCursorPage.js";
import type { ChildIndex } from "./childIndexPage.js";
import { orderedPredicate, orderTerm, type SqlOrder } from "./pageCursor.js";
import { buildQuery, validatePagination } from "./query.js";
import type { CompiledQuery } from "./queryBuilder.js";
import { type RelationExists, relationTarget } from "./relationFilters.js";
import { identityKey } from "./resultResolver.js";

/** null means that arbitrary SQL prevents determining the referenced aliases. */
function aliases(node: unknown): Set<string> | null {
  const found = new Set<string>();
  function visit(value: unknown): boolean {
    if (!value || typeof value !== "object") return true;
    const n = value as Record<string, unknown>;
    if (n.kind === QueryNodeKind.Exists && relationTarget in n) {
      const { query } = value as RelationExists;
      return !("kind" in query) && visit(query.where);
    }
    if (n.kind === QueryNodeKind.Raw || n.kind === QueryNodeKind.Exists)
      return false;
    if (n.kind === QueryNodeKind.Field) found.add(String(n.table));
    if (n.kind === QueryNodeKind.Identifier) {
      const parts = String(n.identifier).split(".");
      if (parts.length !== 2) return false;
      found.add(parts[0]);
    }
    return Object.values(n).every(visit);
  }
  return visit(node) ? found : null;
}

function ancestorPath(compiled: CompiledQuery, index: number): Set<number> {
  const path = new Set<number>();
  while (index >= 0) {
    path.add(index);
    index = compiled.tables[index].parent;
  }
  return path;
}

export function branches(compiled: CompiledQuery): Set<number>[] {
  if (!compiled.canSplit) return [];
  const paths = compiled.tables.flatMap((table, index) =>
    table.relations.size === 0 ? [ancestorPath(compiled, index)] : [],
  );
  for (let index = 1; index < compiled.tables.length; index++) {
    const refs = aliases(compiled.query.join[index - 1].condition);
    const path = ancestorPath(compiled, index);
    if (
      !refs ||
      [...refs].some(
        (ref) => ![...path].some((i) => compiled.tables[i].alias === ref),
      )
    )
      return [];
  }
  return paths;
}

function parentQuery(compiled: CompiledQuery) {
  const { query, tables, plan } = compiled;
  if (query.groupBy || query.having)
    throw new Error(
      "Parent pagination with GROUP BY/HAVING is not supported; use a separate aggregate query.",
    );
  const required = aliases([query.where, query.sort]);
  const needed = new Set<number>();
  if (!required) tables.forEach((_, index) => needed.add(index));
  else
    for (const [index, table] of tables.entries()) {
      if (required.has(table.alias))
        ancestorPath(compiled, index).forEach((i) => needed.add(i));
    }
  // A retained JOIN can itself depend on other JOIN aliases.
  let changed = true;
  while (changed) {
    changed = false;
    for (const index of [...needed]) {
      if (!index) continue;
      const refs = aliases(query.join[index - 1].condition);
      for (const [other, table] of tables.entries()) {
        if (!refs || refs.has(table.alias)) {
          for (const parent of ancestorPath(compiled, other)) {
            if (!needed.has(parent)) {
              needed.add(parent);
              changed = true;
            }
          }
        }
      }
    }
  }
  const ids = plan.unique.map((index) => query.select[index]);
  const joins = query.join.filter((_, index) => needed.has(index + 1));
  const rootEntityIds = plan.unique.map(
    (index) => (query.select[index] as { expr: string }).expr,
  );
  return {
    query: { ...query, select: ids, join: joins, lock: undefined },
    ids: rootEntityIds,
  };
}

/** Test parent membership without multiplying root rows by matching children. */
function qualifiedParents(base: Query, ids: string[], sql: SqlGenerator) {
  let alias = "__v2_qualified";
  if (base.from.alias.toLowerCase() === alias) alias += "_";
  const qualifiedAlias = sql.escapeId(alias);
  const idAliases = ids.map((_, i) => sql.escapeId("__v2_id_" + i));
  const qualified = buildQuery(
    {
      ...base,
      select: ids.map((id, i) => qe.raw(id + " AS " + idAliases[i])),
    },
    sql,
  );
  const match = ids.map((id, i) => {
    const ref = qualifiedAlias + "." + idAliases[i];
    return `(${ref} = ${id} OR (${ref} IS NULL AND ${id} IS NULL))`;
  });
  return qe.raw(
    `EXISTS (SELECT 1 FROM (${qualified}) ${qualifiedAlias} WHERE ${match.join(" AND ")})`,
  );
}

export type ExecutionOptions = {
  /** Split independent relation branches when their SQL semantics permit it. */
  relationStrategy?: "batch" | "joined";
  batchSize?: number;
};

export type CursorWindow = {
  limit: number;
  seek?: BooleanValueExpression;
  nextKey?: unknown[];
  childIndex?: ChildIndex;
  order?: SqlOrder[];
  key?: SqlParameter[];
};

// Record the last requested parent before loading its relations. A concurrent
// deletion during hydration must not hide the fact that more parents exist.
function cursorRows<T>(
  rows: T[],
  cursor: CursorWindow | undefined,
  key: (row: T) => unknown[],
): T[] {
  if (!cursor || rows.length <= cursor.limit) return rows;
  cursor.nextKey = key(rows[cursor.limit - 1]);
  return rows.slice(0, cursor.limit);
}

export async function executeQuery(
  compiled: CompiledQuery,
  client: SQLExecutor,
  sql: SqlGenerator,
  options: ExecutionOptions,
  cursor?: CursorWindow,
) {
  const { query, resolver, plan } = compiled;
  validatePagination(query);
  const batchSize = options.batchSize ?? 500;
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0)
    throw new Error("batchSize must be a positive safe integer");
  if (query.limit === 0) return [];
  const paths =
    options.relationStrategy === "joined" || query.groupBy || query.having
      ? []
      : branches(compiled);
  const split = paths.length > 1;
  const paged =
    query.join.length > 0 &&
    (query.limit !== undefined || (query.offset ?? 0) > 0);
  const carry = new Map();
  const orderFields = cursor?.order?.map((term) => term.expression) ?? [];
  const cursorSort = cursor?.order?.map((term) => orderTerm(sql, term));
  const aggregateOrder = cursor?.order?.some((term) => term.aggregate)
    ? cursor.order
    : undefined;
  const display = new Set(
    aggregateOrder
      ? [...compiled.rootAggregateColumns.keys()].filter(
          (expr) => !orderFields.includes(expr),
        )
      : [],
  );
  const buildAggregatePage =
    cursor && aggregateOrder
      ? (source: Query) =>
          aggregateCursorPage(
            { ...source, limit: cursor.limit + 1 },
            sql,
            aggregateOrder,
            cursor.key,
            display,
            compiled.tables[0].idColumns,
            cursor.childIndex,
          )
      : undefined;
  const seek =
    cursor?.key && cursor.order && !aggregateOrder
      ? orderedPredicate(sql, cursor.order, cursor.key)
      : cursor?.seek;
  const qualify =
    query.join.length > 0 && !!query.where && !query.groupBy && !query.having;
  if (!split && !paged && !qualify && !(seek && !compiled.canSplit)) {
    const rows = await client.rawQuery(
      buildAggregatePage
        ? buildAggregatePage(query)
        : buildQuery(
            {
              ...query,
              select: [...query.select, ...orderFields.map(qe.raw)],
              where: seek ? qe.and(query.where, seek) : query.where,
            },
            sql,
            cursorSort,
          ),
      { rowsAsArray: true },
    );
    const page = cursorRows(rows as unknown as unknown[][], cursor, (row) =>
      orderFields.length
        ? row.slice(-orderFields.length)
        : plan.unique.map((index) => row[index]),
    );
    for (const row of page) resolver(carry, {}, row);
    return resolver.finish(carry);
  }
  const { query: parent, ids } = parentQuery(compiled);
  const sorts = parent.sort ?? [];
  const order = [
    ...(cursorSort ?? sorts.map(sql.nodes.sort)),
    ...ids.map((id) => id + " ASC"),
  ];
  const base = {
    ...parent,
    sort: undefined,
    limit: undefined,
    offset: undefined,
  };
  // Apply the cursor only when choosing parents. Window expressions and related
  // collections must still be evaluated over their original, unpaged row set.
  const pageBase = seek ? { ...base, where: qe.and(base.where, seek) } : base;
  let pageSql: string;
  if (buildAggregatePage) {
    // The correlated membership check can reference the outer lateral values.
    const roots = base.join.length
      ? {
          ...base,
          join: [],
          where: qualifiedParents(
            { ...base, aggregateJoins: undefined },
            ids,
            sql,
          ),
        }
      : base;
    pageSql = buildAggregatePage({
      ...roots,
      select: [...roots.select, ...Array.from(display, qe.raw)],
    });
  } else if (parent.join.length) {
    // Rank complete joined rows, not each sort column separately. This preserves
    // lexicographic ordering and supports booleans as well as numeric/text keys.
    const idAliases = ids.map((_, i) => sql.escapeId("__v2_id_" + i));
    const sortValues =
      cursor?.order ??
      sorts.map((sort) => ({
        expression: sql.nodes.value(sort.field),
        direction: sort.direction ?? "ASC",
      }));
    const sortAliases = sortValues.map((_, i) =>
      sql.escapeId("__v2_sort_" + i),
    );
    const rankAlias = sql.escapeId("__v2_rank");
    const ranked = buildQuery(
      {
        ...pageBase,
        select: [
          ...ids.map((id, i) => qe.raw(id + " AS " + idAliases[i])),
          ...sortValues.map((sort, i) =>
            qe.raw(sort.expression + " AS " + sortAliases[i]),
          ),
          qe.raw(
            "ROW_NUMBER() OVER (PARTITION BY " +
              ids.join(", ") +
              " ORDER BY " +
              order.join(", ") +
              ") AS " +
              rankAlias,
          ),
        ],
      },
      sql,
    );
    const finalOrder = [
      ...sortValues.map((sort, i) =>
        orderTerm(sql, { ...sort, expression: sortAliases[i] }),
      ),
      ...idAliases.map((id) => id + " ASC"),
    ];
    pageSql =
      "SELECT " +
      [...idAliases, ...(orderFields.length ? sortAliases : [])].join(", ") +
      " FROM (" +
      ranked +
      ") " +
      sql.escapeId("__v2_parents") +
      " WHERE " +
      rankAlias +
      " = 1 ORDER BY " +
      finalOrder.join(", ");
  } else {
    pageSql =
      buildQuery(
        {
          ...pageBase,
          select: [...pageBase.select, ...orderFields.map(qe.raw)],
        },
        sql,
      ) +
      " ORDER BY " +
      order.join(", ");
  }
  if (!buildAggregatePage)
    pageSql +=
      (query.limit === undefined ? "" : " LIMIT " + query.limit) +
      (query.offset ? " OFFSET " + query.offset : "");
  const rawKeys = await client.rawQuery(pageSql, { rowsAsArray: true });
  const unique = new Map<string, unknown[]>();
  for (const row of rawKeys) {
    const values = row as unknown as unknown[];
    const key = identityKey(
      orderFields.length ? values.slice(0, ids.length) : values,
      plan.name,
    );
    if (key !== null) unique.set(key, values);
  }
  const parentRows = cursorRows([...unique.values()], cursor, (row) =>
    orderFields.length ? row.slice(-orderFields.length) : row,
  );
  const keys = orderFields.length
    ? parentRows.map((row) => row.slice(0, ids.length))
    : parentRows;
  if (!keys.length) return [];

  // Parent rows carry IDs, display aggregates, then cursor keys. Reuse these
  // driver values across all hydration branches and batches.
  const reuse = new Map<number, number>();
  const pageColumns = [
    ...display,
    ...(aggregateOrder ?? []).map((term) => term.expression),
  ];
  pageColumns.forEach((expression, i) => {
    const index = compiled.rootAggregateColumns.get(expression);
    if (index !== undefined) reuse.set(index, ids.length + i);
  });
  const hydrationSelect = reuse.size
    ? query.select.map((item, index) =>
        reuse.has(index) ? qe.raw("NULL") : item,
      )
    : query.select;
  // Parent filters have already run. Retain only lateral values still selected during hydration.
  const hydrationJoins = query.aggregateJoins?.filter((join) =>
    hydrationSelect.some(
      (item) => item.kind === QueryNodeKind.Raw && item.expr === join.value,
    ),
  );
  function restoreAggregates(values: unknown[], key: string | null) {
    const parentRow = key === null ? undefined : unique.get(key);
    if (parentRow)
      for (const [index, position] of reuse)
        values[index] = parentRow[position];
  }
  if (!compiled.canSplit) {
    // SQL functions/raw expressions may depend on rows outside the page (e.g.
    // windows). Evaluate over every qualifying parent's complete relations,
    // then retain only the selected parents. Neither paging nor batching may
    // reduce the SQL expression's input set.
    const where = query.where ? qualifiedParents(base, ids, sql) : undefined;
    const rows = await client.rawQuery(
      buildQuery(
        {
          ...query,
          aggregateJoins: hydrationJoins,
          select: hydrationSelect,
          where: compiled.rootScope ? qe.and(compiled.rootScope, where) : where,
          limit: undefined,
          offset: undefined,
          sort: compiled.tables.flatMap((table) =>
            table.idColumns.map((column) =>
              qe.sort(qe.field(table.alias, column), "ASC"),
            ),
          ),
        },
        sql,
      ),
      { rowsAsArray: true },
    );
    for (const row of rows) {
      const values = row as unknown as unknown[];
      const key = identityKey(
        plan.unique.map((index) => values[index]),
        plan.name,
      );
      if (key !== null && unique.has(key)) {
        restoreAggregates(values, key);
        resolver(carry, {}, values);
      }
    }
    return resolver.finishOrdered(carry, keys);
  }
  const groups = split ? paths : [new Set(compiled.tables.map((_, i) => i))];
  for (let offset = 0; offset < keys.length; offset += batchSize) {
    const chunk = keys.slice(offset, offset + batchSize);
    const predicate = chunk
      .map(
        (values) =>
          `(${ids.map((id, i) => `${id} ${values[i] === null ? "IS NULL" : `= ${sql.escape(values[i])}`}`).join(" AND ")})`,
      )
      .join(" OR ");
    for (const path of groups) {
      const indexes = compiled.columnOwners.flatMap((owner, index) =>
        path.has(owner) ? [index] : [],
      );
      const branch = {
        ...query,
        aggregateJoins: hydrationJoins,
        select: indexes.map((i) => hydrationSelect[i]),
        join: query.join.filter((_, i) => path.has(i + 1)),
        where: qe.and(compiled.rootScope, qe.raw(predicate)),
        sort: compiled.tables.flatMap((table, index) =>
          path.has(index)
            ? table.idColumns.map((column) =>
                qe.sort(qe.field(table.alias, column), "ASC"),
              )
            : [],
        ),
        limit: undefined,
        offset: undefined,
        groupBy: undefined,
        having: undefined,
      };
      const rows = await client.rawQuery(buildQuery(branch, sql), {
        rowsAsArray: true,
      });
      for (const row of rows) {
        const values: unknown[] = [];
        indexes.forEach((index, i) => {
          values[index] = (row as unknown as unknown[])[i];
        });
        if (reuse.size)
          restoreAggregates(
            values,
            identityKey(
              plan.unique.map((index) => values[index]),
              plan.name,
            ),
          );
        resolver.partial(carry, values);
      }
    }
  }
  return resolver.finishOrdered(carry, keys);
}
