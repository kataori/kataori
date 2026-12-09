import type { MigrationConfig } from "./config.js";
import { createSnapshot } from "./snapshot.js";

/** Generate Mermaid ER source from declared tables and physical foreign keys. */
export function generateErDiagram({
  dialect,
  tables,
}: Pick<MigrationConfig, "dialect" | "tables">): string {
  const schema = createSnapshot(tables, dialect);
  const definitions = new Map(tables.map((item) => [item.name, item]));
  const lines = ["erDiagram"];
  const relationships: string[] = [];
  for (const item of schema.tables) {
    const foreignKeys = Object.entries(item.foreignKeys);
    const foreignColumns = new Set(foreignKeys.flatMap(([, fk]) => fk.columns));
    const uniqueKeys = Object.values(item.indexes)
      .filter((index) => index.unique)
      .map((index) => index.columns);
    const uniqueColumns = new Set(
      uniqueKeys.filter((key) => key.length === 1).map(([column]) => column),
    );
    lines.push(`    "${item.name}" {`);
    for (const name of Object.keys(definitions.get(item.name)!.columns)) {
      const column = item.columns[name];
      const scalar = column.element ?? column;
      const type =
        scalar.kind +
        (scalar.unsigned ? "_unsigned" : "") +
        (column.element ? "[]" : "");
      const keys: string[] = [];
      if (item.primaryKey.includes(name)) keys.push("PK");
      if (foreignColumns.has(name)) keys.push("FK");
      if (uniqueColumns.has(name)) keys.push("UK");
      // Mermaid tokenizes PK, FK and UK as keywords even in the name position.
      const attribute = /^(pk|fk|uk)$/i.test(name) ? "`" + name + "`" : name;
      lines.push(
        `        ${type} ${attribute}${keys.length ? " " + keys.join(", ") : ""}`,
      );
    }
    lines.push("    }");
    for (const [name, fk] of foreignKeys) {
      const parent = fk.columns.some((col) => item.columns[col].nullable)
        ? "|o"
        : "||";
      const identifying = fk.columns.every((col) =>
        item.primaryKey.includes(col),
      );
      // A unique subset of the FK already limits a matched parent to one child.
      const unique = [item.primaryKey, ...uniqueKeys].some(
        (key) => key.length > 0 && key.every((col) => fk.columns.includes(col)),
      );
      const edge =
        parent + (identifying ? "--" : "..") + (unique ? "o|" : "o{");
      relationships.push(
        `    "${fk.references.table}" ${edge} "${item.name}" : "${name} (${fk.references.columns.join(", ")} to ${fk.columns.join(", ")})"`,
      );
    }
  }
  return [...lines, ...relationships, ""].join("\n");
}
