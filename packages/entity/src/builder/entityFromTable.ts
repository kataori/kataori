import type { Column, ColumnValues } from "@kataori/db/schema";
import type { TableColumnNames } from "../lookup.js";
import { EntityBuilder } from "./EntityBuilder.js";

// A table may come from the other ESM/CommonJS build of @kataori/db.
// Describe the public column members consumed here so both builds retain their value types.
type EntityColumns = Readonly<
  Record<
    string,
    Pick<
      Column<unknown>,
      "definition" | "valueType" | "parse" | "generate" | "createDefault"
    >
  >
>;

/** Select physical columns explicitly; computed fields, scopes and writes remain Entity concerns. */
export function entityFromTable<
  const Name extends string,
  const Columns extends EntityColumns,
  const Keys extends readonly string[],
  const Selection extends readonly Extract<keyof Columns, string>[],
>(
  name: Name,
  source: {
    readonly name: string;
    readonly columns: Columns;
    readonly primaryKey: Keys;
  },
  selection: Selection,
): EntityBuilder<
  Name,
  Pick<ColumnValues<Columns>, Selection[number]>,
  Record<never, never>,
  Record<never, never>,
  Keys,
  ColumnValues<Columns> & TableColumnNames<Extract<keyof Columns, string>>
> {
  if (!source.primaryKey.length)
    throw new Error("Entity requires a table primary key");
  const builder = new EntityBuilder(
    name,
    source.name,
    source.primaryKey as readonly string[],
    Object.keys(source.columns).filter(
      (key) => source.columns[key].definition.kind === "uuid",
    ),
  );
  const keys = Object.fromEntries(
    source.primaryKey.map((key) => [key, source.columns[key]]),
  );
  // The shared builder checks scalar key definitions before installing their parsers.
  builder.primaryKey(keys as Parameters<typeof builder.primaryKey>[0]);
  for (const key of selection) {
    if (!Object.hasOwn(source.columns, key))
      throw new Error(`Unknown column: ${key}`);
    const item = source.columns[key];
    const { definition } = item;
    const kind = definition.element?.kind ?? definition.kind;
    builder.addField(
      key,
      {
        name:
          kind === "jsonb"
            ? "JSON"
            : kind === "real" ||
                kind === "doublePrecision" ||
                (kind === "integer" && definition.unsigned)
              ? "Float"
              : ["tinyint", "smallint", "mediumint", "integer"].includes(kind)
                ? "Int"
                : kind === "boolean"
                  ? "Boolean"
                  : kind === "bigint" || kind === "uuid"
                    ? "ID"
                    : "String",
        nullable: definition.nullable || definition.kind === "jsonb",
        array: definition.kind === "array" && kind !== "jsonb",
      },
      key,
      ([value]) => item.parse(value),
    );
  }
  // Defaults also apply to columns that are not exposed as Entity fields.
  for (const [key, item] of Object.entries(source.columns)) {
    if (item.createDefault)
      builder.generatedColumn(
        key,
        () => item.generate() as import("@kataori/db").SqlParameter,
        (value) => item.parse(value) as import("@kataori/db").SqlParameter,
      );
  }
  return builder as unknown as EntityBuilder<
    Name,
    Pick<ColumnValues<Columns>, Selection[number]>,
    Record<never, never>,
    Record<never, never>,
    Keys,
    ColumnValues<Columns> & TableColumnNames<Extract<keyof Columns, string>>
  >;
}
