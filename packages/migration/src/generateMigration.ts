import type { DatabaseDialect } from "@kataori/db";
import type { ForeignKeyDefinition, Table } from "@kataori/db/schema";
import { diffPostgresEnums } from "./postgresEnums.js";
import { createSnapshot, parseSnapshot } from "./snapshot.js";
import {
  columnDefaultSql,
  columnDefinition,
  quoteIdentifier,
  sqlType,
  textOptionsSql,
} from "./sql.js";
import type { MigrationPlan, SchemaSnapshot, TableSnapshot } from "./types.js";

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/** Generate reviewable SQL without connecting to or modifying a database. */
export function generateMigration(options: {
  dialect: DatabaseDialect;
  tables: readonly Table[];
  previous?: SchemaSnapshot;
}): MigrationPlan {
  const next = createSnapshot(options.tables, options.dialect);
  const previous =
    options.previous === undefined
      ? createSnapshot([], options.dialect)
      : parseSnapshot(options.previous);
  if (previous.dialect !== next.dialect)
    throw new Error("Cannot compare snapshots from different dialects");
  const { dialect } = next;
  const q = (name: string) => quoteIdentifier(name, dialect);
  const checkSql = (name: string, expression: string) =>
    `CONSTRAINT ${q(name)} CHECK (${expression})`;
  const dropCheck = (name: string) =>
    `DROP ${dialect === "mysql" ? "CHECK" : "CONSTRAINT"} ${q(name)}`;
  const before = new Map(previous.tables.map((item) => [item.name, item]));
  const after = new Map(next.tables.map((item) => [item.name, item]));
  // Snapshots are canonical; emitted columns follow the current table declaration.
  const columnOrder = new Map(
    options.tables.map((table) => [table.name, Object.keys(table.columns)]),
  );
  const enums =
    dialect === "postgres"
      ? diffPostgresEnums(previous, next)
      : { create: [], drop: [] };
  const statements: string[] = [...enums.create];
  const warnings: string[] = [];
  let destructive = false;
  const warn = (message: string, losesData = false) => {
    warnings.push(message);
    destructive ||= losesData;
  };
  const changedColumn = (
    old: TableSnapshot,
    current: TableSnapshot,
    name: string,
  ) =>
    !Object.hasOwn(current.columns, name) ||
    columnDefinition(name, old.columns[name], dialect) !==
      columnDefinition(name, current.columns[name], dialect);
  // Constraints must be released before changing either endpoint or its supporting indexes.
  const needsRebuild = (
    old: TableSnapshot,
    name: string,
    fk: ForeignKeyDefinition,
  ) => {
    const item = after.get(old.name);
    if (!item || !same(fk, item.foreignKeys[name])) return true;
    const oldTarget = before.get(fk.references.table)!;
    const target = after.get(fk.references.table);
    if (!target) return true;
    return (
      !same(old.indexes, item.indexes) ||
      !same(oldTarget.indexes, target.indexes) ||
      !same(oldTarget.primaryKey, target.primaryKey) ||
      fk.columns.some((column) => changedColumn(old, item, column)) ||
      fk.references.columns.some((column) =>
        changedColumn(oldTarget, target, column),
      )
    );
  };
  const rebuilt = new Set<string>();
  for (const item of previous.tables) {
    for (const [name, fk] of Object.entries(item.foreignKeys)) {
      if (needsRebuild(item, name, fk)) {
        statements.push(
          `ALTER TABLE ${q(item.name)} DROP ${dialect === "mysql" ? "FOREIGN KEY" : "CONSTRAINT"} ${q(name)}`,
        );
        rebuilt.add(JSON.stringify([item.name, name]));
      }
    }
  }
  for (const item of previous.tables) {
    if (!after.has(item.name)) {
      statements.push(`DROP TABLE ${q(item.name)}`);
      warn(
        `Dropping table ${item.name} deletes its data. Renames must be written explicitly in custom SQL.`,
        true,
      );
    }
  }
  // MySQL check names are schema-wide; release names moved between surviving tables first.
  const movedChecks = new Set<string>();
  if (dialect === "mysql") {
    const owners = new Map(
      next.tables.flatMap((t) =>
        Object.keys(t.checks ?? {}).map(
          (name) => [name.toLowerCase(), t.name] as const,
        ),
      ),
    );
    for (const old of previous.tables) {
      if (!after.has(old.name)) continue;
      for (const name of Object.keys(old.checks ?? {})) {
        const owner = owners.get(name.toLowerCase());
        if (owner && owner !== old.name) {
          statements.push(`ALTER TABLE ${q(old.name)} ${dropCheck(name)}`);
          movedChecks.add(name.toLowerCase());
        }
      }
    }
  }
  // Release index names across all tables before recreating any of them.
  for (const item of next.tables) {
    const old = before.get(item.name);
    if (old) {
      for (const [name, index] of Object.entries(old.indexes)) {
        if (!same(index, item.indexes[name]))
          statements.push(
            dialect === "mysql"
              ? `DROP INDEX ${q(name)} ON ${q(item.name)}`
              : `DROP INDEX ${q(name)}`,
          );
      }
    }
  }
  for (const item of next.tables) {
    const old = before.get(item.name);
    const names = columnOrder.get(item.name)!;
    if (!old) {
      const parts = names.map((name) =>
        columnDefinition(name, item.columns[name], dialect),
      );
      if (item.primaryKey.length)
        parts.push(`PRIMARY KEY (${item.primaryKey.map(q).join(", ")})`);
      for (const [name, expression] of Object.entries(item.checks ?? {}))
        parts.push(checkSql(name, expression));
      statements.push(
        `CREATE TABLE ${q(item.name)} (\n  ${parts.join(",\n  ")}\n)${textOptionsSql(item)}`,
      );
    } else {
      const alterStart = statements.length;
      const defaults = textOptionsSql(item);
      if (textOptionsSql(old) !== defaults) {
        // Persist a new snapshot when a table default becomes unmanaged.
        statements.push(
          defaults
            ? `ALTER TABLE ${q(item.name)}${defaults}`
            : `SELECT 1 /* Stop managing text defaults for ${q(item.name)} */`,
        );
      }
      if (!same(old.primaryKey, item.primaryKey))
        throw new Error(
          `Changing primary keys requires custom SQL: ${item.name}`,
        );
      for (const name of Object.keys(old.columns)) {
        if (!Object.hasOwn(item.columns, name)) {
          statements.push(`ALTER TABLE ${q(item.name)} DROP COLUMN ${q(name)}`);
          warn(
            `Dropping column ${item.name}.${name} deletes its data. Renames must be written explicitly in custom SQL.`,
            true,
          );
        }
      }
      for (const name of names) {
        const value = item.columns[name];
        const existing = Object.hasOwn(old.columns, name)
          ? old.columns[name]
          : undefined;
        if (!existing) {
          statements.push(
            `ALTER TABLE ${q(item.name)} ADD COLUMN ${columnDefinition(name, value, dialect)}`,
          );
          if (
            !value.nullable &&
            value.default === undefined &&
            !value.defaultNow &&
            !value.autoIncrement
          )
            warn(
              `Adding required column ${item.name}.${name} may require backfilling existing rows.`,
            );
        } else if (!same(existing, value)) {
          if (
            existing.autoIncrement !== value.autoIncrement ||
            existing.generation !== value.generation ||
            (existing.generation === "serial" && existing.kind !== value.kind)
          )
            throw new Error(
              `Changing autoIncrement requires custom SQL: ${item.name}.${name}`,
            );
          const typeChanged =
            sqlType(existing, dialect) !== sqlType(value, dialect);
          const appendOnlyEnum =
            value.kind === "enum" &&
            existing.kind === "enum" &&
            existing.values!.every((label, i) => label === value.values![i]);
          if (typeChanged && !(dialect === "mysql" && appendOnlyEnum))
            warn(
              `Changing type of ${item.name}.${name} may truncate data or require an explicit conversion.`,
              true,
            );
          if (textOptionsSql(existing) !== textOptionsSql(value))
            warn(
              `Changing character set or collation of ${item.name}.${name} may lose characters or cause unique key conflicts.`,
              true,
            );
          if (existing.nullable && !value.nullable)
            warn(
              `Making ${item.name}.${name} required fails if NULL values exist.`,
            );
          if (dialect === "mysql") {
            if (
              columnDefinition(name, existing, dialect) ===
              columnDefinition(name, value, dialect)
            )
              continue;
            statements.push(
              `ALTER TABLE ${q(item.name)} MODIFY COLUMN ${columnDefinition(name, value, dialect)}`,
            );
          } else {
            const prefix = `ALTER TABLE ${q(item.name)} ALTER COLUMN ${q(name)}`;
            const beforeDefault = columnDefaultSql(existing, dialect);
            const afterDefault = columnDefaultSql(value, dialect);
            if (typeChanged) {
              if (beforeDefault !== undefined)
                statements.push(`${prefix} DROP DEFAULT`);
              const target = sqlType(value, dialect);
              const changesEnum =
                (value.element ?? value).kind === "enum" ||
                (existing.element ?? existing).kind === "enum";
              const viaText =
                existing.kind === "array" && value.kind === "array"
                  ? "text[]"
                  : "text";
              const using = changesEnum
                ? ` USING ${q(name)}::${viaText}::${target}`
                : "";
              statements.push(`${prefix} TYPE ${target}${using}`);
              if (afterDefault !== undefined)
                statements.push(`${prefix} SET DEFAULT ${afterDefault}`);
            } else if (beforeDefault !== afterDefault)
              statements.push(
                afterDefault === undefined
                  ? `${prefix} DROP DEFAULT`
                  : `${prefix} SET DEFAULT ${afterDefault}`,
              );
            if (existing.nullable !== value.nullable)
              statements.push(
                `${prefix} ${value.nullable ? "DROP" : "SET"} NOT NULL`,
              );
          }
        }
      }
      const drops: string[] = [];
      const additions: string[] = [];
      for (const [name, expr] of Object.entries(old.checks ?? {})) {
        if (
          item.checks?.[name] !== expr &&
          !movedChecks.has(name.toLowerCase())
        )
          drops.push(dropCheck(name));
      }
      for (const [name, expr] of Object.entries(item.checks ?? {})) {
        if (old.checks?.[name] !== expr) {
          additions.push("ADD " + checkSql(name, expr));
          warn(
            `Adding CHECK ${item.name}.${name} fails if existing rows violate it.`,
          );
        }
      }
      if (drops.length || additions.length) {
        // Changing the columns and their checks together preserves the old rule if validation fails.
        const prefix = `ALTER TABLE ${q(item.name)} `;
        const changes = statements.splice(alterStart);
        if (dialect === "postgres" && changes.length) {
          // PostgreSQL migrations are transactional. Keep the order of ALTER COLUMN operations.
          if (drops.length) statements.push(prefix + drops.join(", "));
          statements.push(...changes);
          if (additions.length) statements.push(prefix + additions.join(", "));
        } else {
          statements.push(...changes.filter((sql) => !sql.startsWith(prefix)));
          const clauses = changes
            .filter((sql) => sql.startsWith(prefix))
            .map((sql) => sql.slice(prefix.length));
          statements.push(
            prefix + [...drops, ...clauses, ...additions].join(", "),
          );
        }
      }
    }
    for (const [name, index] of Object.entries(item.indexes)) {
      if (!old || !same(old.indexes[name], index)) {
        statements.push(
          `CREATE ${index.unique ? "UNIQUE " : ""}INDEX ${q(name)} ON ${q(item.name)} (${index.columns.map(q).join(", ")})`,
        );
        if (old && index.unique)
          warn(`Unique index ${name} fails if duplicate values exist.`);
      }
    }
  }
  // All referenced tables and unique indexes now exist, including cycles and self references.
  for (const item of next.tables) {
    const old = before.get(item.name);
    for (const [name, fk] of Object.entries(item.foreignKeys)) {
      if (
        !old ||
        !Object.hasOwn(old.foreignKeys, name) ||
        rebuilt.has(JSON.stringify([item.name, name]))
      ) {
        statements.push(
          `ALTER TABLE ${q(item.name)} ADD CONSTRAINT ${q(name)} FOREIGN KEY (${fk.columns.map(q).join(", ")}) REFERENCES ${q(fk.references.table)} (${fk.references.columns.map(q).join(", ")}) ON DELETE ${fk.onDelete} ON UPDATE ${fk.onUpdate}`,
        );
        if (old)
          warn(
            `Foreign key ${name} fails if existing rows have no matching referenced row.`,
          );
      }
    }
  }
  statements.push(...enums.drop);
  return Object.freeze({
    statements: Object.freeze(statements),
    sql: statements.length ? `${statements.join(";\n\n")};\n` : "",
    warnings: Object.freeze(warnings),
    destructive,
    snapshot: next,
  });
}
