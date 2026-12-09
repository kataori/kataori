import type { DatabaseDialect } from "@kataori/db";
import {
  assertSchemaName,
  type ColumnDefinition,
  type MysqlTextOptions,
} from "@kataori/db/schema";

export function quoteIdentifier(
  name: string,
  dialect: DatabaseDialect,
): string {
  assertSchemaName(name);
  return dialect === "mysql" ? `\`${name}\`` : `"${name}"`;
}
export function textOptionsSql(value: MysqlTextOptions): string {
  return (
    (value.charset ? " CHARACTER SET " + value.charset : "") +
    (value.collation ? " COLLATE " + value.collation : "")
  );
}

export function sqlType(
  value: ColumnDefinition,
  dialect: DatabaseDialect,
): string {
  switch (value.kind) {
    case "enum":
      return dialect === "mysql"
        ? `ENUM(${value.values!.map(sqlLiteral).join(",")})`
        : quoteIdentifier(value.enumName!, dialect);
    case "jsonb":
    case "array":
    case "timestamptz":
      if (dialect !== "postgres")
        throw new Error(`${value.kind} requires PostgreSQL`);
      if (value.kind === "array")
        return sqlType(value.element!, dialect) + "[]";
      return value.kind === "jsonb" ? "JSONB" : "TIMESTAMP(6) WITH TIME ZONE";
    case "uuid":
      return dialect === "postgres" ? "UUID" : "BINARY(16)";
    case "tinyint":
    case "smallint":
    case "mediumint":
    case "integer":
    case "bigint":
      return value.kind.toUpperCase() + (value.unsigned ? " UNSIGNED" : "");
    case "char":
      return `CHAR(${value.length})`;
    case "date":
      return "DATE";
    case "time":
      return (
        (value.precision === undefined ? "TIME" : `TIME(${value.precision})`) +
        " WITHOUT TIME ZONE"
      );
    case "real":
      return "REAL";
    case "doublePrecision":
      return "DOUBLE PRECISION";
    case "varchar":
      return `VARCHAR(${value.length})`;
    case "text":
      return "TEXT";
    case "boolean":
      return "BOOLEAN";
    case "decimal":
      return `DECIMAL(${value.precision}, ${value.scale})`;
    case "timestamp":
      return dialect === "mysql"
        ? "DATETIME(6)"
        : "TIMESTAMP(6) WITHOUT TIME ZONE";
  }
}
export function sqlLiteral(
  value: Exclude<ColumnDefinition["default"], undefined>,
): string {
  if (value === null) return "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number") return String(value);
  // Avoid SQL-mode dependent escaping. Such defaults require a reviewed custom migration.
  if (value.includes("\\") || value.includes(String.fromCharCode(0)))
    throw new Error(
      "Backslash and NUL defaults require a custom SQL migration",
    );
  return `'${value.replaceAll("'", "''")}'`;
}
export function columnDefaultSql(
  value: ColumnDefinition,
  dialect: DatabaseDialect,
) {
  if (value.defaultNow) return "CURRENT_TIMESTAMP";
  if (value.default === undefined) return undefined;
  if (
    dialect === "mysql" &&
    value.kind === "uuid" &&
    typeof value.default === "string"
  )
    return `(UNHEX('${value.default.replaceAll("-", "")}'))`;
  return sqlLiteral(value.default);
}
export function columnDefinition(
  name: string,
  value: ColumnDefinition,
  dialect: DatabaseDialect,
): string {
  if (
    dialect === "mysql" &&
    value.kind === "text" &&
    value.default !== undefined
  )
    throw new Error("MySQL TEXT defaults require a custom SQL migration");
  const defaultSql = columnDefaultSql(value, dialect);
  const type =
    value.generation === "serial"
      ? value.kind === "bigint"
        ? "BIGSERIAL"
        : value.kind === "smallint"
          ? "SMALLSERIAL"
          : "SERIAL"
      : sqlType(value, dialect);
  const identity =
    value.autoIncrement &&
    dialect === "postgres" &&
    value.generation !== "serial"
      ? ` GENERATED ${value.generation === "always" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY`
      : "";
  return `${quoteIdentifier(name, dialect)} ${type}${textOptionsSql(value)}${identity}${value.nullable ? " NULL" : " NOT NULL"}${defaultSql !== undefined ? ` DEFAULT ${defaultSql}` : ""}${value.autoIncrement && dialect === "mysql" ? " AUTO_INCREMENT" : ""}`;
}
