import type { DatabaseDialect } from "@kataori/db";
import {
  type Column,
  column,
  type ForeignKeyAction,
  type Table,
  table,
} from "@kataori/db/schema";
import { checkTokens } from "./checkExpression.js";
import { validateForeignKeys, withForeignKeyIndexes } from "./foreignKeys.js";
import { postgresEnums } from "./postgresEnums.js";
import type { SchemaSnapshot } from "./types.js";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid schema snapshot object");
  return value as Record<string, unknown>;
}
function only(value: Record<string, unknown>, keys: string[]) {
  if (Object.keys(value).some((key) => !keys.includes(key)))
    throw new Error("Unknown schema snapshot property");
}
function strings(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    throw new Error("Expected schema column names");
  return value;
}
function parseColumn(input: unknown): Column<unknown> {
  const value = object(input);
  only(value, [
    "kind",
    "enumName",
    "values",
    "element",
    "nullable",
    "autoIncrement",
    "generation",
    "defaultNow",
    "unsigned",
    "length",
    "charset",
    "collation",
    "precision",
    "scale",
    "default",
  ]);
  if (
    typeof value.nullable !== "boolean" ||
    typeof value.autoIncrement !== "boolean"
  )
    throw new Error("Invalid column flags");
  let result: Column<unknown>;
  switch (value.kind) {
    case "enum":
      result = column.enum(value.enumName as string, strings(value.values));
      break;
    case "jsonb":
      result = column.jsonb();
      break;
    case "timestamptz":
      result = column.timestamptz();
      break;
    case "array":
      if (object(value.element).kind === "array")
        throw new Error("Nested array definitions are not supported");
      result = column.array(parseColumn(value.element));
      break;
    case "uuid":
      result = column.uuid();
      break;
    case "tinyint":
    case "smallint":
    case "mediumint":
    case "integer":
    case "bigint":
      result = column[value.kind]({ unsigned: value.unsigned === true });
      break;
    case "char":
      result = column.char(value.length as number);
      break;
    case "time":
      result = column.time(value.precision as number | undefined);
      break;
    case "real":
    case "doublePrecision":
    case "date":
      result = column[value.kind]();
      break;
    case "varchar":
      result = column.varchar(value.length as number);
      break;
    case "text":
      result = column.text();
      break;
    case "boolean":
      result = column.boolean();
      break;
    case "decimal":
      result = column.decimal(value.precision as number, value.scale as number);
      break;
    case "timestamp":
      result = column.timestamp();
      break;
    default:
      throw new Error("Unsupported column kind");
  }
  if (
    (value.kind !== "enum" &&
      (value.enumName !== undefined || value.values !== undefined)) ||
    (value.kind !== "array" && value.element !== undefined) ||
    (value.kind !== "varchar" &&
      value.kind !== "char" &&
      value.length !== undefined) ||
    (value.unsigned !== undefined &&
      (value.unsigned !== true || !result.definition.unsigned)) ||
    (value.defaultNow !== undefined && value.defaultNow !== true) ||
    (value.generation !== undefined &&
      (!value.autoIncrement ||
        !["serial", "always"].includes(String(value.generation)))) ||
    (value.kind !== "decimal" &&
      ((value.kind !== "time" && value.precision !== undefined) ||
        value.scale !== undefined))
  )
    throw new Error("Invalid column type options");
  if (value.charset !== undefined)
    result = result.charset(value.charset as string);
  if (value.collation !== undefined)
    result = result.collation(value.collation as string);
  if (value.nullable) result = result.nullable();
  if (Object.hasOwn(value, "default")) {
    const literal = value.default;
    if (
      literal !== null &&
      !["string", "number", "boolean"].includes(typeof literal)
    )
      throw new Error("Invalid column default");
    result = result.default(literal as string | number | boolean | null);
  }
  if (value.defaultNow) result = result.defaultNow();
  if (value.autoIncrement)
    result = result.autoIncrement(
      value.generation as "serial" | "always" | undefined,
    );
  return result;
}

/** Validate persisted JSON before it can participate in SQL generation. */
export function parseSnapshot(input: string | unknown): SchemaSnapshot {
  const value = object(typeof input === "string" ? JSON.parse(input) : input);
  only(value, ["version", "dialect", "tables"]);
  if (
    value.version !== 1 ||
    !["mysql", "postgres"].includes(value.dialect as string) ||
    !Array.isArray(value.tables)
  )
    throw new Error("Unsupported schema snapshot version or dialect");
  const definitions = value.tables.map((input) => {
    const item = object(input);
    only(item, [
      "name",
      "columns",
      "primaryKey",
      "checks",
      "indexes",
      "foreignKeys",
      "charset",
      "collation",
    ]);
    const foreignKeys = Object.fromEntries(
      Object.entries(
        item.foreignKeys === undefined ? {} : object(item.foreignKeys),
      ).map(([name, input]) => {
        const fk = object(input);
        only(fk, ["columns", "references", "onDelete", "onUpdate"]);
        const references = object(fk.references);
        only(references, ["table", "columns"]);
        for (const key of ["onDelete", "onUpdate"]) {
          if (Object.hasOwn(fk, key) && typeof fk[key] !== "string")
            throw new Error("Invalid foreign key action");
        }
        return [
          name,
          {
            columns: strings(fk.columns),
            references: {
              table: references.table as string,
              columns: strings(references.columns),
            },
            onDelete: fk.onDelete as ForeignKeyAction | undefined,
            onUpdate: fk.onUpdate as ForeignKeyAction | undefined,
          },
        ];
      }),
    );
    const indexes = Object.fromEntries(
      Object.entries(object(item.indexes)).map(([name, input]) => {
        const index = object(input);
        only(index, ["columns", "unique"]);
        if (index.unique !== undefined && typeof index.unique !== "boolean")
          throw new Error("Invalid unique index flag");
        return [
          name,
          {
            columns: strings(index.columns),
            unique: index.unique as boolean | undefined,
          },
        ];
      }),
    );
    return table(
      item.name as string,
      Object.fromEntries(
        Object.entries(object(item.columns)).map(([name, input]) => [
          name,
          parseColumn(input),
        ]),
      ),
      {
        primaryKey: strings(item.primaryKey),
        checks: item.checks as Record<string, string> | undefined,
        indexes,
        foreignKeys,
        charset: item.charset as string | undefined,
        collation: item.collation as string | undefined,
      },
    );
  });
  return snapshot(definitions, value.dialect as DatabaseDialect);
}

function snapshot(
  tables: readonly Table[],
  dialect: DatabaseDialect,
): SchemaSnapshot {
  if (dialect !== "mysql" && dialect !== "postgres")
    throw new Error("Unsupported database dialect");
  tables = tables.map((item) => withForeignKeyIndexes(item, dialect));
  validateForeignKeys(tables, dialect);
  const tableNames = new Set<string>();
  const relations = new Set<string>();
  const mysqlChecks = new Set<string>();
  for (const item of tables) {
    if (dialect === "postgres" && (item.charset || item.collation))
      throw new Error("charset and collation require MySQL");
    for (const [name, { definition }] of Object.entries(item.columns)) {
      if (
        dialect === "mysql" &&
        definition.autoIncrement &&
        item.primaryKey[0] !== name
      )
        throw new Error(
          "MySQL autoIncrement requires the first primary key column",
        );
      if (
        dialect === "mysql" &&
        ([
          "jsonb",
          "array",
          "timestamptz",
          "date",
          "time",
          "char",
          "real",
          "doublePrecision",
        ].includes(definition.kind) ||
          definition.generation ||
          definition.defaultNow)
      )
        throw new Error(`${definition.kind} requires PostgreSQL`);
      const scalar = definition.element ?? definition;
      if (dialect === "postgres" && (scalar.charset || scalar.collation))
        throw new Error("charset and collation require MySQL");
      if (
        dialect === "postgres" &&
        (scalar.kind === "mediumint" || scalar.unsigned)
      )
        throw new Error("MEDIUMINT and unsigned integers require MySQL");
      if (dialect === "postgres" && scalar.kind === "tinyint")
        throw new Error(
          "PostgreSQL does not support TINYINT; use smallint or a custom SQL migration",
        );
      if (scalar.kind === "enum") {
        if (
          dialect === "postgres" &&
          scalar.values!.some((v) => Buffer.byteLength(v) > 63)
        )
          throw new Error("PostgreSQL enum labels cannot exceed 63 bytes");
        if (dialect === "mysql" && scalar.values!.some((v) => v.endsWith(" ")))
          throw new Error("MySQL strips trailing spaces from enum labels");
      }
    }
    const name = item.name.toLowerCase();
    if (tableNames.has(name)) throw new Error(`Duplicate table: ${item.name}`);
    tableNames.add(name);
    relations.add(name);
    if (item.primaryKey.length) relations.add(`${name}_pkey`);
  }
  const result = [...tables]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((item) => {
      const names = Object.keys(item.columns).map((name) => name.toLowerCase());
      if (new Set(names).size !== names.length)
        throw new Error(`Duplicate column: ${item.name}`);
      const localIndexes = new Set<string>();
      for (const name of Object.keys(item.indexes)) {
        const key = name.toLowerCase();
        if (
          key === "primary" ||
          localIndexes.has(key) ||
          (dialect === "postgres" && relations.has(key))
        )
          throw new Error(`Conflicting index name: ${name}`);
        localIndexes.add(key);
        if (dialect === "postgres") relations.add(key);
      }
      const constraintNames = new Set(
        dialect === "postgres"
          ? Object.keys(item.foreignKeys).map((name) => name.toLowerCase())
          : [],
      );
      if (dialect === "postgres" && item.primaryKey.length)
        constraintNames.add((item.name + "_pkey").slice(0, 63).toLowerCase());
      for (const [name, expression] of Object.entries(item.checks ?? {})) {
        const key = name.toLowerCase();
        if (
          constraintNames.has(key) ||
          (dialect === "mysql" && mysqlChecks.has(key))
        )
          throw new Error("Conflicting CHECK name: " + name);
        constraintNames.add(key);
        mysqlChecks.add(key);
        checkTokens(expression, dialect);
      }
      return Object.freeze({
        name: item.name,
        ...(item.checks && { checks: item.checks }),
        ...(item.charset && { charset: item.charset }),
        ...(item.collation && { collation: item.collation }),
        columns: Object.freeze(
          Object.fromEntries(
            Object.keys(item.columns)
              .sort()
              .map((name) => [
                name,
                Object.freeze({ ...item.columns[name].definition }),
              ]),
          ),
        ),
        primaryKey: Object.freeze([...item.primaryKey]),
        foreignKeys: Object.freeze(
          Object.fromEntries(
            Object.keys(item.foreignKeys)
              .sort()
              .map((name) => [name, item.foreignKeys[name]]),
          ),
        ),
        indexes: Object.freeze(
          Object.fromEntries(
            Object.keys(item.indexes)
              .sort()
              .map((name) => [
                name,
                Object.freeze({
                  columns: Object.freeze([...item.indexes[name].columns]),
                  unique: item.indexes[name].unique === true,
                }),
              ]),
          ),
        ),
      });
    });
  const schema = Object.freeze({
    version: 1 as const,
    dialect,
    tables: Object.freeze(result),
  });
  if (dialect === "postgres") postgresEnums(schema);
  return schema;
}

export function createSnapshot(
  tables: readonly Table[],
  dialect: DatabaseDialect,
): SchemaSnapshot {
  // Round-trip definitions through validation; callers may also supply structural values from JS.
  return parseSnapshot({
    version: 1,
    dialect,
    tables: tables.map((item) => ({
      name: item.name,
      charset: item.charset,
      collation: item.collation,
      columns: Object.fromEntries(
        Object.entries(item.columns).map(([name, value]) => [
          name,
          value.definition,
        ]),
      ),
      primaryKey: item.primaryKey,
      checks: item.checks,
      indexes: item.indexes,
      foreignKeys: item.foreignKeys,
    })),
  });
}
export function serializeSnapshot(value: SchemaSnapshot): string {
  return `${JSON.stringify(parseSnapshot(value), null, 2)}\n`;
}
