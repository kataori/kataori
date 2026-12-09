import { type SqlParameter, snapshotStatement } from "@kataori/db";
import type { Entity } from "./types.js";
import type { EntityWriteValues } from "./writes.js";

export type GeneratedColumn = {
  column: string;
  generate: () => SqlParameter;
  parse: (value: unknown) => SqlParameter;
};

export type ContextColumnValue = string | number | bigint | boolean;
export type ContextColumn = {
  column: string;
  value: (ctx: unknown) => ContextColumnValue;
};
export type TimestampOptions = {
  /** DB column names; false disables that timestamp. */
  createdAt?: string | false;
  updatedAt?: string | false;
  /** Application clock, called once per mapped row write. */
  now?: () => Date;
};
export type TimestampSettings = Required<TimestampOptions>;

export function checkManagedColumn(column: string): void {
  if (typeof column !== "string" || !column.trim() || column.includes("."))
    throw new Error(
      "Managed column names must be non-empty, unqualified identifiers",
    );
}

export function contextColumnValue(
  value: ContextColumnValue,
): ContextColumnValue {
  if (
    !["string", "number", "bigint", "boolean"].includes(typeof value) ||
    (typeof value === "number" &&
      (!Number.isFinite(value) ||
        (Number.isInteger(value) && !Number.isSafeInteger(value))))
  )
    throw new Error(
      "contextColumn requires a non-null SQL scalar (use string or bigint for large integers)",
    );
  return value;
}

/** Apply to mapper output and relationship-only updates; never mutate input. */
export function applyWriteSettings(
  entity: Entity,
  operation: "create" | "update",
  values: EntityWriteValues,
  ctx: unknown,
): EntityWriteValues {
  const result = { ...values };
  for (const binding of entity.contextColumns ?? []) {
    if (operation === "update") {
      if (Object.hasOwn(result, binding.column))
        throw new Error(`Cannot update context column: ${binding.column}`);
      continue;
    }
    const value = contextColumnValue(binding.value(ctx));
    if (Object.hasOwn(result, binding.column)) {
      const supplied = result[binding.column];
      // Only bigint/string representations are equivalent; never coerce DECIMAL through Number.
      if (
        supplied !== value &&
        !(
          ((typeof supplied === "bigint" && typeof value === "string") ||
            (typeof supplied === "string" && typeof value === "bigint")) &&
          String(supplied) === String(value)
        )
      )
        throw new Error(`Conflicting context column: ${binding.column}`);
    }
    Object.defineProperty(result, binding.column, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  for (const binding of entity.generatedColumns ?? []) {
    if (operation !== "create") continue;
    const value = Object.hasOwn(result, binding.column)
      ? result[binding.column]
      : binding.generate();
    Object.defineProperty(result, binding.column, {
      value: binding.parse(value),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  const timestamps = entity.timestamps;
  if (timestamps) {
    const { createdAt, updatedAt, now } = timestamps;
    for (const column of [createdAt, updatedAt])
      if (column !== false && Object.hasOwn(result, column))
        throw new Error(`Timestamp column is managed by Entity: ${column}`);
    if (
      (operation === "create" && createdAt !== false) ||
      updatedAt !== false
    ) {
      const date = now();
      if (!(date instanceof Date) || !Number.isFinite(date.getTime()))
        throw new Error("timestamps.now must return a valid Date");
      for (const column of [
        operation === "create" ? createdAt : false,
        updatedAt,
      ])
        if (column !== false)
          Object.defineProperty(result, column, {
            value: new Date(date.getTime()),
            enumerable: true,
            writable: true,
            configurable: true,
          });
    }
  }
  return snapshotWriteValues(result);
}

export function snapshotWriteValues(
  values: EntityWriteValues,
): EntityWriteValues {
  const columns = Object.keys(values);
  const snapshot = snapshotStatement({
    text: "",
    values: columns.map((column) => values[column]),
  });
  return Object.fromEntries(
    columns.map((column, i) => [column, snapshot.values[i]]),
  );
}
