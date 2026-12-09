import type { DBClient, QueryResponse } from "@kataori/db";
import {
  type Column,
  type ColumnDefinition,
  type ForeignKeyAction,
  type ForeignKeyDefinition,
  type IndexDefinition,
  type Table,
  table,
} from "@kataori/db/schema";
import { catalogCheck, checkTokens } from "../checkExpression.js";
import { generateMigration } from "../generateMigration.js";
import { groups, mysqlCatalog, postgresCatalog } from "./driftCatalog.js";
import { dumpColumn } from "./dumpColumns.js";
import { historyTable } from "./ledger.js";

const unsupported = {
  mysql: `SELECT BINARY event_object_table AS tbl,BINARY trigger_name AS name,'trigger' AS kind FROM information_schema.triggers WHERE trigger_schema=DATABASE()
    UNION ALL SELECT table_name,partition_name,'partition' FROM information_schema.partitions WHERE table_schema=DATABASE() AND partition_name IS NOT NULL`,
  postgres: `SELECT t.relname AS tbl, c.conname AS name, 'constraint ' || c.contype::text AS kind
    FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class t ON t.oid=c.conrelid
    WHERE t.relnamespace=current_schema()::regnamespace AND (c.contype='x' OR c.condeferrable)
    UNION ALL SELECT t.relname,g.tgname,'trigger' FROM pg_catalog.pg_trigger g JOIN pg_catalog.pg_class t ON t.oid=g.tgrelid
    WHERE t.relnamespace=current_schema()::regnamespace AND NOT g.tgisinternal`,
};

type Definition = {
  row: QueryResponse[number];
  columns: Record<string, Column<unknown>>;
  primaryKey: string[];
  checks: Record<string, string>;
  indexes: Record<string, IndexDefinition>;
  foreignKeys: Record<string, ForeignKeyDefinition>;
};

function action(value: unknown): ForeignKeyAction {
  switch (value) {
    case "a":
    case "NO ACTION":
      return "NO ACTION";
    case "r":
    case "RESTRICT":
      return "RESTRICT";
    case "c":
    case "CASCADE":
      return "CASCADE";
    case "n":
    case "SET NULL":
      return "SET NULL";
    default:
      throw new Error("Unsupported foreign key action: " + value);
  }
}

async function readTables(
  session: Pick<DBClient, "dialect" | "rawQuery">,
  legacyHistoryTable?: string,
) {
  const mysql = session.dialect === "mysql";
  const catalog = mysql ? mysqlCatalog : postgresCatalog;
  const tables = new Map<string, Definition>();
  for (const row of await session.rawQuery(catalog.tables)) {
    if (row.tbl === historyTable || row.tbl === legacyHistoryTable) continue;
    if (
      mysql
        ? row.storage_engine !== "InnoDB"
        : row.relkind !== "r" ||
          row.relpersistence !== "p" ||
          row.relrowsecurity ||
          row.relhassubclass ||
          row.relispartition
    )
      throw new Error("Unsupported table properties: " + row.tbl);
    tables.set(String(row.tbl), {
      row,
      columns: Object.create(null),
      primaryKey: [],
      checks: Object.create(null),
      indexes: Object.create(null),
      foreignKeys: Object.create(null),
    });
  }
  for (const row of await session.rawQuery(unsupported[session.dialect])) {
    if (tables.has(String(row.tbl)))
      throw new Error(`Unsupported ${row.kind}: ${row.tbl}.${row.name}`);
  }
  for (const row of await session.rawQuery(catalog.columns)) {
    const target = tables.get(String(row.tbl));
    if (!target) continue;
    try {
      target.columns[String(row.col)] = dumpColumn(row, mysql);
    } catch (error) {
      throw new Error(
        `${row.tbl}.${row.col}: ${error instanceof Error ? error.message : error}`,
        { cause: error },
      );
    }
  }
  for (const row of await session.rawQuery(catalog.checks)) {
    const target = tables.get(String(row.tbl));
    if (!target) continue;
    if (!Number(row.enforced) || row.valid === false || row.no_inherit)
      throw new Error(`Unsupported CHECK attributes: ${row.tbl}.${row.name}`);
    const expression = catalogCheck(String(row.expr), session.dialect);
    try {
      checkTokens(expression, session.dialect);
    } catch (cause) {
      throw new Error(`Unsupported CHECK expression: ${row.tbl}.${row.name}`, {
        cause,
      });
    }
    target.checks[String(row.name)] = expression;
  }
  for (const parts of groups(await session.rawQuery(catalog.indexes), "idx")) {
    const first = parts[0];
    const target = tables.get(String(first.tbl));
    if (!target) continue;
    if (
      String(first.method).toLowerCase() !== "btree" ||
      parts.some(
        (p) =>
          p.col == null ||
          p.prefix_len ||
          p.ordering === "D" ||
          p.visible === "NO" ||
          p.included ||
          Number(p.flags ?? 0) !== 0 ||
          p.predicate ||
          p.valid === false ||
          p.nulls_not_distinct ||
          p.default_opclass === false ||
          p.custom_collation,
      )
    )
      throw new Error(`Unsupported index: ${first.tbl}.${first.idx}`);
    const columns = parts.map((p) => String(p.col));
    if (mysql ? first.idx === "PRIMARY" : first.pk) target.primaryKey = columns;
    else
      target.indexes[String(first.idx)] = {
        columns,
        unique: !Number(first.nonuniq),
      };
  }
  for (const parts of groups(
    await session.rawQuery(catalog.foreignKeys),
    "fk",
  )) {
    const first = parts[0];
    const target = tables.get(String(first.tbl));
    if (!target) continue;
    if (
      !tables.has(String(first.target)) ||
      first.deferrable ||
      first.valid === false ||
      (first.match_type && first.match_type !== "s") ||
      first.delete_columns
    )
      throw new Error(
        `Unsupported foreign key: ${first.tbl}.${first.fk} -> ${first.target}`,
      );
    target.foreignKeys[String(first.fk)] = {
      columns: parts.map((p) => String(p.col)),
      references: {
        table: String(first.target),
        columns: parts.map((p) => String(p.refcol)),
      },
      onDelete: action(first.del),
      onUpdate: action(first.upd),
    };
  }
  return [...tables.keys()].sort().map((name) => {
    const { row, columns, primaryKey, checks, indexes, foreignKeys } =
      tables.get(name)!;
    return table(name, columns, {
      primaryKey,
      checks,
      indexes,
      foreignKeys,
      charset: row.charset == null ? undefined : String(row.charset),
      collation: row.coll == null ? undefined : String(row.coll),
      comment: row.comment_text ? String(row.comment_text) : undefined,
    });
  });
}

function columnSource(def: ColumnDefinition): string {
  let args = "";
  switch (def.kind) {
    case "array":
      args = columnSource(def.element!);
      break;
    case "enum":
      args = JSON.stringify(def.enumName) + ", " + JSON.stringify(def.values);
      break;
    case "decimal":
      args = def.precision + ", " + def.scale;
      break;
    case "time":
      if (def.precision !== undefined) args = String(def.precision);
      break;
    case "char":
    case "varchar":
      args = String(def.length);
      break;
  }
  if (def.unsigned) args = "{ unsigned: true }";
  let source = `column.${def.kind}(${args})`;
  if (def.charset) source += `.charset(${JSON.stringify(def.charset)})`;
  if (def.collation) source += `.collation(${JSON.stringify(def.collation)})`;
  if (def.nullable) source += ".nullable()";
  if (def.default !== undefined)
    source += `.default(${JSON.stringify(def.default)})`;
  if (def.defaultNow) source += ".defaultNow()";
  if (def.autoIncrement)
    source += `.autoIncrement(${def.generation ? JSON.stringify(def.generation) : ""})`;
  return source;
}

function tableSource(item: Table) {
  const columns = Object.entries(item.columns).map(
    ([name, col]) =>
      `  ${name === "__proto__" ? '["__proto__"]' : JSON.stringify(name)}: ${columnSource(col.definition)}${col.commentText ? ".comment(" + JSON.stringify(col.commentText) + ")" : ""},`,
  );
  const options = JSON.stringify(
    {
      primaryKey: item.primaryKey,
      checks: item.checks,
      indexes: Object.keys(item.indexes).length ? item.indexes : undefined,
      foreignKeys: Object.keys(item.foreignKeys).length
        ? item.foreignKeys
        : undefined,
      charset: item.charset,
      collation: item.collation,
      comment: item.comment,
    },
    null,
    2,
  ).replace(/^(\s*)"__proto__":/gm, '$1["__proto__"]:');
  return [
    `export const table_${item.name} = table(${JSON.stringify(item.name)}, {`,
    ...columns,
    `}, ${options});`,
    "",
  ].join("\n");
}

/** Export editable table definitions from the current database/schema. The caller owns the connection. */
export async function dumpDatabaseSchema(
  session: Pick<DBClient, "dialect" | "rawQuery">,
  { legacyHistoryTable }: { legacyHistoryTable?: string } = {},
): Promise<string> {
  const tables = await readTables(session, legacyHistoryTable);
  // Reject definitions the migration generator cannot recreate before producing a module.
  generateMigration({ tables, dialect: session.dialect });
  return [
    ...(tables.length
      ? ['import { column, table } from "@kataori/db/schema";', ""]
      : []),
    ...tables.map(tableSource),
    `export const tables = [${tables.map((item) => "table_" + item.name).join(", ")}] as const;`,
    "",
  ].join("\n");
}
