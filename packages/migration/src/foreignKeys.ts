import type { DatabaseDialect } from "@kataori/db";
import { type Table, table } from "@kataori/db/schema";
import { sqlType } from "./sql.js";

const sameColumns = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((name, i) => name === b[i]);

/** Make MySQL's required child indexes explicit so later migrations can manage them. */
export function withForeignKeyIndexes(
  item: Table,
  dialect: DatabaseDialect,
): Table {
  if (dialect !== "mysql") return item;
  const indexes = { ...item.indexes };
  for (const [name, fk] of Object.entries(item.foreignKeys).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const keys = [
      item.primaryKey,
      ...Object.values(indexes).map((index) => index.columns),
    ];
    if (
      keys.some((keys) => fk.columns.every((column, i) => keys[i] === column))
    )
      continue;
    if (
      Object.keys(indexes).some(
        (key) => key.toLowerCase() === name.toLowerCase(),
      )
    )
      throw new Error(`Foreign key supporting index name conflicts: ${name}`);
    Object.defineProperty(indexes, name, {
      value: { columns: fk.columns, unique: false },
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return table(item.name, item.columns, {
    ...item,
    indexes,
  });
}

export function validateForeignKeys(
  tables: readonly Table[],
  dialect: DatabaseDialect,
): void {
  const byName = new Map(tables.map((item) => [item.name, item]));
  const globalNames = new Set<string>();
  for (const item of tables) {
    const localNames = new Set<string>();
    if (item.primaryKey.length)
      localNames.add(`${item.name}_pkey`.slice(0, 63).toLowerCase());
    for (const [name, fk] of Object.entries(item.foreignKeys)) {
      const key = name.toLowerCase();
      if (localNames.has(key) || (dialect === "mysql" && globalNames.has(key)))
        throw new Error(`Conflicting foreign key name: ${name}`);
      localNames.add(key);
      globalNames.add(key);
      const target = byName.get(fk.references.table);
      if (!target)
        throw new Error(
          `Unknown referenced table: ${fk.references.table} (${name})`,
        );
      const referenced = fk.references.columns;
      if (referenced.some((column) => !Object.hasOwn(target.columns, column)))
        throw new Error(`Unknown referenced column: ${name}`);
      if (
        ![
          target.primaryKey,
          ...Object.values(target.indexes)
            .filter((index) => index.unique)
            .map((index) => index.columns),
        ].some((columns) => sameColumns(columns, referenced))
      )
        throw new Error(
          `Foreign key must reference a primary key or unique index: ${name}`,
        );
      fk.columns.forEach((column, i) => {
        const source = item.columns[column].definition;
        const destination = target.columns[referenced[i]].definition;
        if (sqlType(source, dialect) !== sqlType(destination, dialect))
          throw new Error(`Foreign key column types must match: ${name}`);
        if (dialect === "mysql") {
          for (const option of ["charset", "collation"] as const) {
            if (
              source[option] &&
              destination[option] &&
              source[option] !== destination[option]
            )
              throw new Error(
                `Foreign key column ${option} must match: ${name}`,
              );
          }
        }
        if (dialect === "mysql" && source.kind === "text")
          throw new Error(`MySQL TEXT foreign keys are not supported: ${name}`);
      });
    }
  }
}
