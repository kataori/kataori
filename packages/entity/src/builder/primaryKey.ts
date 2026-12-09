import type { Column, ColumnDefinition } from "@kataori/db/schema";
import {
  type PrimaryKeyParsers,
  type PrimaryKeyValue,
  validateKeyColumns,
} from "../lookup.js";
import type { Entity } from "../types.js";

// Structural typing also accepts columns from the other ESM/CommonJS build.
type KeyColumn = Pick<Column<PrimaryKeyValue | null>, "definition" | "parse">;
export type PrimaryKeyBinding =
  | PrimaryKeyParsers[string]
  | KeyColumn
  | {
      readonly column: KeyColumn;
      parse(value: unknown): PrimaryKeyValue;
    };

export type KeyInputType<Binding extends PrimaryKeyBinding> =
  Binding extends PrimaryKeyParsers[string]
    ? ReturnType<Binding>
    : Binding extends {
          column: KeyColumn;
          parse(value: infer Input): PrimaryKeyValue;
        }
      ? unknown extends Input
        ? PrimaryKeyValue
        : Extract<Input, PrimaryKeyValue>
      : Binding extends KeyColumn
        ? NonNullable<ReturnType<Binding["parse"]>>
        : never;

export function configurePrimaryKey(
  entity: Entity,
  bindings: Record<string, PrimaryKeyBinding>,
) {
  const keys = entity.idColumns;
  validateKeyColumns(keys);
  if (
    !bindings ||
    Reflect.ownKeys(bindings).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(bindings, key))
  )
    throw new Error(
      "primaryKey must define every primary key column and no others",
    );

  const parsers: PrimaryKeyParsers = Object.create(null);
  const definitions: Record<string, ColumnDefinition> = Object.create(null);
  const uuids = new Set(entity.uuidColumns);
  const integers = new Set(entity.integerKeyColumns);
  for (const key of keys) {
    const binding = bindings[key];
    if (typeof binding === "function") {
      parsers[key] = binding;
      continue;
    }
    if (!binding || typeof binding !== "object")
      throw new TypeError("Expected a primary key parser or column definition");
    const column = "column" in binding ? binding.column : binding;
    if (
      !column?.definition ||
      typeof column.parse !== "function" ||
      typeof binding.parse !== "function"
    )
      throw new TypeError("Expected a primary key parser or column definition");
    const definition = column.definition;
    if (definition.kind === "array" || definition.kind === "jsonb")
      throw new TypeError("Entity primary keys require scalar SQL values");
    definitions[key] = definition;
    uuids.delete(key);
    integers.delete(key);
    if (definition.kind === "uuid") uuids.add(key);
    if (
      ["tinyint", "smallint", "mediumint", "integer", "bigint"].includes(
        definition.kind,
      )
    )
      integers.add(key);
    const parse = "column" in binding ? binding.parse.bind(binding) : undefined;
    parsers[key] = (input) => {
      const value = column.parse(parse ? parse(input) : input);
      if (value == null)
        throw new TypeError("Primary key values cannot be null or undefined");
      return value;
    };
  }
  entity.primaryKeyParsers = parsers;
  entity.primaryKeyColumns = Object.freeze(definitions);
  entity.uuidColumns = Object.freeze([...uuids]);
  entity.integerKeyColumns = Object.freeze([...integers]);
}
