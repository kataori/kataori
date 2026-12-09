import { quoteIdentifier, sqlLiteral } from "./sql.js";
import type { SchemaSnapshot } from "./types.js";

/** PostgreSQL enum names have schema-wide identity, including when used in arrays. */
export function postgresEnums(schema: SchemaSnapshot) {
  const enums = new Map<string, readonly string[]>();
  const tables = new Set(schema.tables.map((table) => table.name));
  for (const table of schema.tables) {
    for (const column of Object.values(table.columns)) {
      const scalar = column.element ?? column;
      if (scalar.kind !== "enum") continue;
      const name = scalar.enumName!;
      const labels = scalar.values!;
      if (tables.has(name))
        throw new Error("Enum name conflicts with table: " + name);
      const existing = enums.get(name);
      if (existing && JSON.stringify(existing) !== JSON.stringify(labels))
        throw new Error("Conflicting labels for PostgreSQL enum: " + name);
      enums.set(name, labels);
    }
  }
  return enums;
}

export function diffPostgresEnums(
  previous: SchemaSnapshot,
  next: SchemaSnapshot,
) {
  const before = postgresEnums(previous);
  const after = postgresEnums(next);
  const create: string[] = [];
  const drop: string[] = [];
  for (const [name, labels] of after) {
    const type = quoteIdentifier(name, "postgres");
    const old = before.get(name);
    if (!old) {
      create.push(
        `CREATE TYPE ${type} AS ENUM (${labels.map(sqlLiteral).join(", ")})`,
      );
      continue;
    }
    const oldLabels = new Set(old);
    if (
      JSON.stringify(labels.filter((label) => oldLabels.has(label))) !==
      JSON.stringify(old)
    )
      throw new Error(
        "Removing or reordering PostgreSQL enum labels requires custom SQL: " +
          name,
      );
    let oldIndex = 0;
    for (const label of labels) {
      if (oldLabels.has(label)) {
        oldIndex++;
        continue;
      }
      // An enum value added in this transaction can only be used as a default after commit.
      if (
        next.tables.some((t) =>
          Object.values(t.columns).some(
            (c) => c.enumName === name && c.default === label,
          ),
        )
      )
        throw new Error(
          "Add the enum label and set its default in separate migrations: " +
            name,
        );
      const neighbor = old[oldIndex];
      create.push(
        `ALTER TYPE ${type} ADD VALUE ${sqlLiteral(label)}${neighbor === undefined ? "" : " BEFORE " + sqlLiteral(neighbor)}`,
      );
    }
  }
  for (const name of before.keys()) {
    if (!after.has(name))
      drop.push("DROP TYPE " + quoteIdentifier(name, "postgres"));
  }
  return { create, drop };
}
