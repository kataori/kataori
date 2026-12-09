import type { FieldColumn } from "../types.js";
import type { FieldColumns } from "./EntityBuilder.js";
import type { GQLTypeWithOption } from "./gqlTypes.js";

export type FieldInput<Value> = {
  columns: (context: unknown, alias: string) => FieldColumn[];
  read: (values: unknown[]) => Value;
};
export type InputValues<Inputs extends readonly FieldInput<unknown>[]> = {
  -readonly [I in keyof Inputs]: ReturnType<Inputs[I]["read"]>;
};
export function inputColumns(columns: FieldColumns) {
  if (typeof columns === "function")
    return (ctx: unknown, alias: string) => [...columns(ctx, alias)];
  const copy = typeof columns === "string" ? [columns] : [...columns];
  return () => [...copy];
}
export const fieldInput = {
  column<Value>(
    name: string,
    parse: (value: unknown) => Value,
  ): FieldInput<Value> {
    return { columns: () => [name], read: ([value]) => parse(value) };
  },
  columns<Value>(
    columns: FieldColumns,
    parse: (values: unknown[]) => Value,
  ): FieldInput<Value> {
    return { columns: inputColumns(columns), read: parse };
  },
  /** Validate/narrow context before exposing it to a column callback. */
  withContext<Context>(
    parse: (value: unknown) => Context,
    columns: (ctx: Context, alias: string) => readonly FieldColumn[],
  ): FieldColumns {
    return (ctx, alias) => columns(parse(ctx), alias);
  },
};

type Scalar<Name extends string> = Name extends "String"
  ? string
  : Name extends "ID"
    ? string | number
    : Name extends "Int" | "Float"
      ? number
      : Name extends "Boolean"
        ? boolean
        : unknown;
type List<Value, Many extends boolean> = Many extends true ? Value[] : Value;
type Nullable<Value, Null extends boolean> = Null extends true
  ? Value | null
  : Value;
type DefinedValue<Type extends GQLTypeWithOption> = Type extends {
  validate: (value: unknown) => value is infer Value;
}
  ? NonNullable<Value>
  : Scalar<Type["name"]>;
export type GQLValue<Type extends GQLTypeWithOption> = Nullable<
  List<DefinedValue<Type>, Type["array"]>,
  Type["nullable"]
>;

/** Strict APIs reject incompatible results rather than silently coercing DB values. */
export function checkGQLValue(
  type: GQLTypeWithOption,
  value: unknown,
  field: string,
): void {
  if (value === null && type.nullable) return;
  if (type.array) {
    if (!Array.isArray(value))
      throw new Error(`Invalid GraphQL result for ${field}: expected an array`);
    for (const item of value)
      checkGQLValue({ ...type, array: false, nullable: false }, item, field);
    return;
  }
  const valid =
    type.name === "String"
      ? typeof value === "string"
      : type.name === "Boolean"
        ? typeof value === "boolean"
        : type.name === "Int"
          ? typeof value === "number" &&
            Number.isInteger(value) &&
            value >= -2147483648 &&
            value <= 2147483647
          : type.name === "Float"
            ? typeof value === "number" && Number.isFinite(value)
            : type.name === "ID"
              ? typeof value === "string" ||
                (typeof value === "number" && Number.isSafeInteger(value))
              : value !== null && value !== undefined;
  if (!valid || (type.validate && !type.validate(value)))
    throw new Error(
      `Invalid GraphQL result for ${field}: expected ${type.name}${type.nullable ? " or null" : ""}`,
    );
}

export function defaultResolver<Type>(results: unknown[]): Type {
  return results[0] as Type;
}
