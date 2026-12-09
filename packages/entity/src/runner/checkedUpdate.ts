/// <reference lib="es2024.promise" />
import {
  type CommandResponse,
  QExpr as qe,
  type SQLExecutor,
  sqlFor,
} from "@kataori/db";
import type { Entity, Query } from "../types.js";
import { checkWriteValues } from "../writeChecks.js";
import type { EntityWriteValues } from "../writes.js";
import { buildWriteLockQuery } from "./query.js";
import { decodeLockedRow } from "./uuidColumns.js";

export type ValidateLockedRows = (rows: EntityWriteValues[]) => Promise<void>;

/** Suspend the first check at its first missing column. Only that path needs a transaction. */
export async function checkUpdate(
  entity: Entity,
  values: EntityWriteValues,
  ctx: unknown,
  update: () => Promise<CommandResponse>,
  updateLocked: (validate: ValidateLockedRows) => Promise<CommandResponse>,
): Promise<CommandResponse> {
  const requested = Promise.withResolvers<void>();
  const first = Promise.withResolvers<EntityWriteValues>();
  const checking = checkWriteValues(entity, values, "update", ctx, () => {
    requested.resolve();
    return first.promise;
  });
  const needsRow = await Promise.race([
    requested.promise.then(() => true),
    checking.then(() => false),
  ]);
  if (!needsRow) return update();

  try {
    return await updateLocked(async (rows) => {
      if (!rows.length) {
        // There is no write to validate. Release the suspended callback.
        first.reject(new Error("No matching row"));
        await checking.catch(() => {});
        return;
      }
      first.resolve(rows[0]);
      await checking;
      for (let i = 1; i < rows.length; i++) {
        await checkWriteValues(
          entity,
          values,
          "update",
          ctx,
          async () => rows[i],
        );
      }
    });
  } catch (error) {
    // Acquiring the transaction or selecting its rows can fail before validation resumes.
    first.reject(error);
    throw error;
  }
}

/** Restrict the UPDATE to exactly the rows whose existing values passed validation. */
export async function lockedUpdateWhere(
  client: SQLExecutor,
  query: Query,
  entity: Entity,
  validate: ValidateLockedRows,
) {
  const sql = sqlFor(client);
  const keys = entity.idColumns;
  const rows = await client.rawQuery(buildWriteLockQuery(query, keys, sql));
  await validate(rows.map((row) => decodeLockedRow(entity, row)));
  if (!rows.length) return undefined;

  const keyColumns = keys.map((key) => qe.field(query.from.alias, key));
  const tuples = rows.map((row) =>
    keys.map((key) => {
      if (!Object.hasOwn(row, key) || row[key] == null)
        throw new Error("Missing primary key in locked row: " + key);
      return row[key];
    }),
  );
  return qe.and(query.where!, qe.tupleIn(keyColumns, tuples));
}
