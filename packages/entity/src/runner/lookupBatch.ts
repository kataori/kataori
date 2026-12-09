import {
  qe,
  type SQLExecutor,
  type SqlGenerator,
  type SqlParameter,
} from "@kataori/db";
import type { Entity } from "../types.js";
import { branches, type ExecutionOptions } from "./executeQuery.js";
import { type LookupEntry, lookupSlots, slotQuery } from "./lookupSlots.js";
import { buildQuery } from "./query.js";
import type { CompiledQuery } from "./queryBuilder.js";
import { identityKey } from "./resultResolver.js";
import { escapeColumn } from "./uuidColumns.js";

export async function lookupBatch(
  entity: Entity,
  compiled: CompiledQuery,
  client: SQLExecutor,
  sql: SqlGenerator,
  keys: [string, SqlParameter][][],
  options: ExecutionOptions,
) {
  const size = options.batchSize ?? 500;
  if (!Number.isSafeInteger(size) || size <= 0)
    throw new Error("batchSize must be a positive safe integer");
  const { query, resolver, tables } = compiled;
  const distinct = new Map<string, LookupEntry>();
  keys.forEach((key, index) => {
    const token = identityKey(
      key.map(([, value]) => value),
      entity.name,
    )!;
    const entry = distinct.get(token);
    if (entry) entry.positions.push(index);
    else distinct.set(token, { key, positions: [index] });
  });
  const entries = Array.from(distinct.values());
  const output = Array<Record<string, unknown> | null>(keys.length).fill(null);
  const paths = options.relationStrategy === "joined" ? [] : branches(compiled);
  const groups = paths.length > 1 ? paths : [new Set(tables.map((_, i) => i))];
  const alias = sql.escapeId(query.from.alias);
  const projections = groups.map((path) => {
    const indexes = compiled.columnOwners.flatMap((owner, i) =>
      path.has(owner) ? [i] : [],
    );
    const branch = {
      ...query,
      select: indexes.map((i) =>
        qe.raw(sql.nodes.select(query.select[i]) + " AS c" + i),
      ),
      join: query.join.filter((_, i) => path.has(i + 1)),
      sort: tables.flatMap((table, i) =>
        path.has(i)
          ? table.idColumns.map((c) => qe.sort(qe.field(table.alias, c), "ASC"))
          : [],
      ),
    };
    return { indexes, branch };
  });
  const shareLookup = compiled.canShareLookup();
  for (let start = 0; start < entries.length; start += size) {
    const chunk = entries.slice(start, start + size);
    const results = chunk.map(() => new Map());
    // Row locks and arbitrary expressions (in particular windows) are local to each lookup.
    const source = shareLookup ? lookupSlots(entity, chunk, sql) : undefined;
    for (const { indexes, branch } of projections) {
      let statement: string;
      if (source) {
        statement = slotQuery(
          source,
          branch,
          indexes,
          compiled.plan.unique,
          sql,
        );
      } else {
        const statements = chunk.map(({ key }, slot) => {
          const where = qe.and(
            query.where,
            ...key.map(([column, value]) =>
              qe.raw(
                alias +
                  "." +
                  sql.escapeId(column) +
                  " = " +
                  escapeColumn(sql, entity, column, value),
              ),
            ),
          );
          const inner = buildQuery({ ...branch, where }, sql);
          return (
            "SELECT found.*, " + slot + " AS slot FROM (" + inner + ") found"
          );
        });
        statement = statements.join(" UNION ALL ");
      }
      const rows = await client.rawQuery(statement, { rowsAsArray: true });
      for (const record of rows) {
        const values: unknown[] = [];
        indexes.forEach((index, i) => {
          values[index] = record[i];
        });
        resolver.partial(results[Number(record[indexes.length])], values);
      }
    }
    results.forEach((carry, slot) => {
      const [row] = resolver.finish(carry);
      for (const pos of chunk[slot].positions) output[pos] = row ?? null;
    });
  }
  return output;
}
