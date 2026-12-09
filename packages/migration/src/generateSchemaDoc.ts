import type { MigrationConfig } from "./config.js";
import { createSnapshot } from "./snapshot.js";
import { sqlType, textOptionsSql } from "./sql.js";

// Render user text literally in Markdown paragraphs and table cells.
function text(value: string) {
  return value
    .replace(/[&<>|\\`*_~[\]#!+-]/g, (char) => `&#${char.charCodeAt(0)};`)
    .replace(/\r\n|[\r\n]/g, "<br>");
}

const identifiers = (names: readonly string[]) =>
  names.map((name) => `\`${name}\``).join(", ");

/** Render the configured schema as GitHub-flavored Markdown, without connecting to a database. */
export function generateSchemaDoc({
  tables,
  dialect,
}: Pick<MigrationConfig, "tables" | "dialect">): string {
  const schema = createSnapshot(tables, dialect);
  const definitions = new Map(tables.map((item) => [item.name, item]));
  const lines = ["# Database schema", "", `Dialect: \`${dialect}\``];
  if (!schema.tables.length) lines.push("", "No tables.");
  for (const item of schema.tables) {
    const definition = definitions.get(item.name)!;
    lines.push("", `## \`${item.name}\``);
    if (textOptionsSql(item))
      lines.push("", `Table default: \`${textOptionsSql(item).trim()}\``);
    if (definition.comment) lines.push("", text(definition.comment));
    if (item.primaryKey.length)
      lines.push("", `Primary key: ${identifiers(item.primaryKey)}`);
    lines.push(
      "",
      "| Column | SQL type | Nullable | Default | Auto increment | Comment |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    for (const [name, declared] of Object.entries(definition.columns)) {
      const column = item.columns[name];
      const defaultValue = column.defaultNow
        ? "`CURRENT_TIMESTAMP`"
        : column.default === undefined
          ? "—"
          : text(JSON.stringify(column.default));
      const scalar = column.element ?? column;
      const type = sqlType(column, dialect) + textOptionsSql(column);
      const displayType =
        scalar.kind === "enum"
          ? text(
              type +
                (dialect === "postgres"
                  ? " " + JSON.stringify(scalar.values)
                  : ""),
            )
          : `\`${type}\``;
      lines.push(
        `| \`${name}\` | ${displayType} | ${column.nullable ? "Yes" : "No"} | ${defaultValue} | ${column.generation ?? (column.autoIncrement ? "Yes" : "No")} | ${text(declared.commentText ?? "")} |`,
      );
    }
    if (item.checks) {
      lines.push(
        "",
        "### Check constraints",
        "",
        "| Constraint | Expression |",
        "| --- | --- |",
      );
      for (const [name, expression] of Object.entries(item.checks))
        lines.push(`| \`${name}\` | ${text(expression)} |`);
    }
    if (Object.keys(item.indexes).length) {
      lines.push(
        "",
        "### Indexes",
        "",
        "| Index | Columns | Unique |",
        "| --- | --- | --- |",
      );
      for (const [name, index] of Object.entries(item.indexes))
        lines.push(
          `| \`${name}\` | ${identifiers(index.columns)} | ${index.unique ? "Yes" : "No"} |`,
        );
    }
    if (Object.keys(item.foreignKeys).length) {
      lines.push(
        "",
        "### Foreign keys",
        "",
        "| Constraint | Columns | References | ON DELETE | ON UPDATE |",
        "| --- | --- | --- | --- | --- |",
      );
      for (const [name, fk] of Object.entries(item.foreignKeys))
        lines.push(
          `| \`${name}\` | ${identifiers(fk.columns)} | \`${fk.references.table}\` (${identifiers(fk.references.columns)}) | ${fk.onDelete} | ${fk.onUpdate} |`,
        );
    }
  }
  return `${lines.join("\n")}\n`;
}
