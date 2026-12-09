import { type SqlParameter, snapshotStatement } from "@kataori/db";
import { GraphQLError } from "graphql";
import { errorCode } from "./errorCode.js";
import type { Entity } from "./types.js";
import { snapshotWriteValues } from "./writeSettings.js";
import type { EntityWriteValues } from "./writes.js";

export type WriteCheckContext = {
  readonly operation: "create" | "update";
  readonly ctx: unknown;
  /** Read assigned values first. Reading stored values on update holds row locks
   * until transaction end. Overlapping multi-row or nested writes can deadlock. */
  readonly getValues: <Column extends string>(
    ...columns: Column[]
  ) => Promise<Record<Column, SqlParameter>>;
};
export type WriteCheck<Value> = (
  value: Value,
  env: WriteCheckContext,
) => boolean | Promise<boolean>;
/** DB column names in the values supplied to the current row write. */
export type EntityWriteCheck = WriteCheck<Readonly<Partial<EntityWriteValues>>>;
export type ColumnWriteOptions<Column extends string = string> = {
  column?: Column;
  check?: WriteCheck<SqlParameter>;
};

function invalidInput(subject: string) {
  return new GraphQLError(`Write check failed for ${subject}`, {
    extensions: { code: errorCode.BAD_USER_INPUT },
  });
}

export async function checkWriteValues(
  entity: Entity,
  values: EntityWriteValues,
  operation: WriteCheckContext["operation"],
  ctx: unknown,
  existing?: () => Promise<EntityWriteValues>,
) {
  if (!entity.columnChecks?.length && !entity.writeChecks?.length) return;
  let lockedRow: Promise<EntityWriteValues> | undefined;
  async function getValues<Column extends string>(...columns: Column[]) {
    let stored: EntityWriteValues | undefined;
    if (existing && columns.some((column) => !Object.hasOwn(values, column))) {
      lockedRow ??= existing();
      stored = await lockedRow;
    }
    const requested = columns.map((column) => {
      if (Object.hasOwn(values, column)) return values[column];
      if (stored && Object.hasOwn(stored, column)) return stored[column];
      throw new GraphQLError(
        `Missing required column: ${entity.name}.${column}`,
        {
          extensions: { code: errorCode.BAD_USER_INPUT },
        },
      );
    });
    const copy = snapshotStatement({ text: "", values: requested }).values;
    return Object.fromEntries(
      columns.map((column, i) => [column, copy[i]]),
    ) as Record<Column, SqlParameter>;
  }
  const env: WriteCheckContext = Object.freeze({
    operation,
    ctx,
    getValues,
  });
  for (const { column, check } of entity.columnChecks ?? []) {
    if (!Object.hasOwn(values, column)) continue;
    const [value] = snapshotStatement({
      text: "",
      values: [values[column]],
    }).values;
    if ((await check(value, env)) !== true)
      throw invalidInput(`${entity.name}.${column}`);
  }
  for (const check of entity.writeChecks ?? []) {
    // Give each check its own Date/Buffer values so checks cannot alter the write or each other.
    const row = snapshotWriteValues(values);
    Object.setPrototypeOf(row, null);
    Object.freeze(row);
    if ((await check(row, env)) !== true) throw invalidInput(entity.name);
  }
}
