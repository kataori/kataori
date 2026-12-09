import { type SqlParameter, snapshotStatement } from "@kataori/db";
import type { Entity, TargetFields } from "./types.js";

export type PrimaryKeyValue = Exclude<SqlParameter, null>;
export type PrimaryKeyParsers = Record<
  string,
  (value: unknown) => PrimaryKeyValue
>;
export type KeyColumns<Keys extends string | readonly string[]> =
  Keys extends string ? readonly [Keys] : Keys;

// A shared table definition includes physical columns hidden from GraphQL.
declare const physicalColumns: unique symbol;
export type TableColumnNames<Name extends string> = {
  readonly [physicalColumns]: Name;
};
export type PhysicalColumnName<T> =
  T extends TableColumnNames<infer Name> ? Name : string;
export type EntityColumnName<E> = E extends {
  readonly [lookupTypes]: { columns: infer Columns };
}
  ? PhysicalColumnName<Columns>
  : string;

declare const lookupTypes: unique symbol;
export type EntityLookupTypes<
  Keys extends readonly string[],
  Columns extends object,
  Default extends TargetFields | undefined,
> = {
  readonly [lookupTypes]: { keys: Keys; columns: Columns; default: Default };
};
export type ExplicitKeyType<Value> = { readonly explicitKeyType: Value };
export type WithColumnType<Columns, Column extends string, Value> = Omit<
  Columns,
  Column
> & {
  [K in Column]: K extends keyof Columns
    ? Columns[K] extends ExplicitKeyType<unknown>
      ? Columns[K]
      : Value
    : Value;
};
type ColumnValue<Columns, Key> = Key extends keyof Columns
  ? Columns[Key] extends ExplicitKeyType<infer Value>
    ? Value
    : unknown extends Columns[Key]
      ? PrimaryKeyValue
      : Extract<Columns[Key], PrimaryKeyValue>
  : PrimaryKeyValue;
type KeyInput<
  Keys extends readonly string[],
  Columns,
> = number extends Keys["length"]
  ? PrimaryKeyValue | Record<string, PrimaryKeyValue>
  : Keys extends readonly [infer Key]
    ? ColumnValue<Columns, Key>
    : { [Key in Keys[number]]: ColumnValue<Columns, Key> };
export type EntityPrimaryKey<E> = E extends {
  readonly [lookupTypes]: {
    keys: infer Keys extends readonly string[];
    columns: infer Columns;
  };
}
  ? KeyInput<Keys, Columns>
  : PrimaryKeyValue | Record<string, PrimaryKeyValue>;
/** Named DB primary-key columns, including single-column keys. */
export type EntityPrimaryKeyData<E> = E extends {
  readonly [lookupTypes]: {
    keys: infer Keys extends readonly string[];
    columns: infer Columns;
  };
}
  ? { [Key in Keys[number]]: ColumnValue<Columns, Key> }
  : Record<string, PrimaryKeyValue>;

export type EntityDefaultSelection<E> = E extends {
  readonly [lookupTypes]: { default: infer Default };
}
  ? Default
  : undefined;

/** Root names are checked by the builder; related field names are checked against the complete registry. */
export type DefaultSelectionShape =
  | readonly []
  | readonly (
      | string
      | { name: string; tableAlias?: string; fields: DefaultSelectionShape }
    )[];
export type BuilderDefaultSelection<Fields, Relations> =
  | readonly []
  | readonly (
      | Extract<keyof Fields, string>
      | {
          [R in Extract<keyof Relations, string>]: {
            name: R;
            tableAlias?: string;
            fields: DefaultSelectionShape;
          };
        }[Extract<keyof Relations, string>]
    )[];

export type DefaultSelectionTarget<T extends DefaultSelectionShape> = {
  readonly [I in keyof T]: T[I] extends string
    ? T[I]
    : T[I] extends {
          name: infer Name extends string;
          fields: infer Fields extends DefaultSelectionShape;
        }
      ? {
          name: Name;
          fields: (context: unknown) => DefaultSelectionTarget<Fields>;
        }
      : never;
};

export function defaultSelectionTarget(
  target: DefaultSelectionShape,
  ancestors = new Set<object>(),
): TargetFields {
  if (!Array.isArray(target) || ancestors.has(target) || ancestors.size >= 32)
    throw new TypeError(
      "defaultSelection must be a finite selection array (maximum depth 32)",
    );
  ancestors.add(target);
  try {
    return target.map((item) => {
      if (typeof item === "string") return item;
      if (!item || typeof item !== "object" || typeof item.name !== "string")
        throw new TypeError("Invalid defaultSelection relation");
      const fields = defaultSelectionTarget(item.fields, ancestors);
      return {
        name: item.name,
        tableAlias: item.tableAlias,
        fields: () => snapshotSelection(fields),
      };
    });
  } finally {
    ancestors.delete(target);
  }
}

export function validateKeyColumns(columns: readonly string[]) {
  if (
    !columns.length ||
    columns.some(
      (column) =>
        typeof column !== "string" || !column.trim() || column.includes("."),
    ) ||
    new Set(columns).size !== columns.length
  )
    throw new Error(
      "Primary key requires distinct, non-empty, unqualified DB columns",
    );
}

export function snapshotSelection(target: TargetFields): TargetFields {
  if (!Array.isArray(target))
    throw new TypeError("defaultSelection requires an array");
  return target.map((item) => {
    if (typeof item === "string") return item;
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.name !== "string" ||
      typeof item.fields !== "function"
    )
      throw new TypeError("Invalid defaultSelection relation");
    return { ...item };
  });
}

/** Validate and copy keys before any async client lookup. No numeric coercion. */
export function primaryKeyValues(
  entity: Entity,
  id: unknown,
): [string, SqlParameter][] {
  const columns = entity.idColumns;
  validateKeyColumns(columns);
  let values: unknown[];
  if (columns.length === 1) values = [id];
  else {
    if (
      !id ||
      typeof id !== "object" ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(id))
    )
      throw new TypeError(
        `${entity.name} requires a composite primary key object`,
      );
    const keys = Reflect.ownKeys(id);
    if (
      keys.length !== columns.length ||
      columns.some((column) => !Object.hasOwn(id, column))
    )
      throw new TypeError(
        `${entity.name} requires exactly these primary key columns: ${columns.join(", ")}`,
      );
    values = columns.map((column) => (id as Record<string, unknown>)[column]);
  }
  values = values.map((value, index) => {
    if (value === null || value === undefined)
      throw new TypeError("Primary key values cannot be null or undefined");
    const parser = entity.primaryKeyParsers?.[columns[index]];
    const parsed = parser ? parser(value) : value;
    if (parsed === null || parsed === undefined)
      throw new TypeError("Primary key values cannot be null or undefined");
    if (
      typeof parsed === "number" &&
      Number.isInteger(parsed) &&
      !Number.isSafeInteger(parsed)
    )
      throw new TypeError("Unsafe numeric primary key; use a string or bigint");
    return parsed;
  });
  const snapshot = snapshotStatement({
    text: "",
    values: values as SqlParameter[],
  });
  return columns.map((column, index) => [column, snapshot.values[index]]);
}
