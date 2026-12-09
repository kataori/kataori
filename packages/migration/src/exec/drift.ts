import type {
  DatabaseDialect,
  QueryResponse,
  SQLTransaction,
} from "@kataori/db";
import { catalogCheck, checkDescription } from "../checkExpression.js";
import { sqlType } from "../sql.js";
import type { SchemaSnapshot } from "../types.js";
import { groups, mysqlCatalog, postgresCatalog } from "./driftCatalog.js";
import { historyTable } from "./ledger.js";

type Schema = Map<string, Map<string, string>>;
type Row = QueryResponse[number];
const list = (columns: readonly string[]) => "(" + columns.join(", ") + ")";
const id = (name: string) =>
  /^[a-zA-Z_][a-zA-Z_0-9]*$/.test(name) ? name : JSON.stringify(name);

function physicalType(type: string) {
  // Keep enum labels and quoted PostgreSQL names case-sensitive.
  if (/^enum\(/i.test(type)) return "ENUM" + type.slice(4);
  return type
    .toUpperCase()
    .replace(/^CHARACTER VARYING/, "VARCHAR")
    .replace(/^CHARACTER\(/, "CHAR(")
    .replace(
      /^(TINYINT|SMALLINT|MEDIUMINT|INT|BIGINT)\(\d+\) UNSIGNED$/,
      "$1 UNSIGNED",
    )
    .replace(/^NUMERIC/, "DECIMAL")
    .replace(/^INT\b/, "INTEGER")
    .replace(/^TIMESTAMP (WITH(?:OUT)? TIME ZONE)(\[\])?$/, "TIMESTAMP(6) $1$2")
    .replace(/,\s*/g, ",");
}

function formatDefault(value: string | null, type: string) {
  if (value === null) return "";
  if (
    /^(DECIMAL|BIGINT|SMALLINT|MEDIUMINT|INTEGER|TINYINT)/.test(type) &&
    /^-?\d+(\.\d+)?$/.test(value)
  ) {
    value = value
      .replace(/^(-?)0+(?=\d)/, "$1")
      .replace(/(\.\d*?)0+$/, "$1")
      .replace(/\.$/, "");
    if (value === "-0") value = "0";
    return " DEFAULT " + value;
  }
  if (type === "BOOLEAN") return " DEFAULT " + value.toUpperCase();
  if (type === "TIMESTAMP(6) WITH TIME ZONE") {
    // Compare instants across session time zones without discarding microseconds.
    const iso = value.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00");
    const millis = Date.parse(iso);
    if (Number.isFinite(millis))
      return (
        " DEFAULT " +
        new Date(millis).toISOString().slice(0, 19) +
        "." +
        (/\.(\d+)/.exec(iso)?.[1] ?? "").padEnd(6, "0") +
        "Z"
      );
  }
  if (/^(DATETIME|TIMESTAMP)/.test(type))
    value = value
      .replace("T", " ")
      .replace(/Z$/, "")
      .replace(/(\.\d*?)0+$/, "$1")
      .replace(/\.$/, "");
  return " DEFAULT " + JSON.stringify(value);
}

function expectedSchema(snapshot: SchemaSnapshot): Schema {
  const schema: Schema = new Map();
  const mysql = snapshot.dialect === "mysql";
  for (const table of snapshot.tables) {
    const parts = new Map<string, string>();
    schema.set(table.name, parts);
    if (table.charset) parts.set("default charset", table.charset);
    if (table.collation) parts.set("default collation", table.collation);
    for (const [name, col] of Object.entries(table.columns)) {
      if (col.charset)
        parts.set("column " + id(name) + " charset", col.charset);
      if (col.collation)
        parts.set("column " + id(name) + " collation", col.collation);
      const scalar = col.element ?? col;
      const type =
        !mysql && scalar.kind === "enum"
          ? enumDescription(
              scalar.enumName!,
              scalar.values!,
              col.kind === "array",
            )
          : physicalType(
              mysql && col.kind === "boolean"
                ? "TINYINT(1)"
                : sqlType(col, snapshot.dialect),
            );
      const def =
        col.default == null
          ? null
          : mysql && typeof col.default === "boolean"
            ? String(Number(col.default))
            : String(col.default);
      parts.set(
        "column " + id(name),
        type +
          (col.nullable ? " NULL" : " NOT NULL") +
          (col.generation === "serial"
            ? " SERIAL"
            : col.generation === "always"
              ? " GENERATED ALWAYS AS IDENTITY"
              : col.autoIncrement
                ? " AUTO INCREMENT"
                : "") +
          (col.defaultNow ? " DEFAULT CURRENT_TIMESTAMP" : "") +
          formatDefault(
            type === "BINARY(16)" && def ? def.replaceAll("-", "") : def,
            type,
          ),
      );
    }
    for (const [name, expression] of Object.entries(table.checks ?? {}))
      parts.set(
        "check " + id(name),
        checkDescription(expression, snapshot.dialect, table.columns),
      );
    if (table.primaryKey.length)
      parts.set("primary key", list(table.primaryKey.map(id)));
    for (const [name, index] of Object.entries(table.indexes))
      parts.set(
        "index " + id(name),
        (index.unique ? "UNIQUE " : "") +
          "BTREE " +
          list(index.columns.map(id)),
      );
    for (const [name, fk] of Object.entries(table.foreignKeys))
      parts.set(
        "foreign key " + id(name),
        foreignKey(
          fk.columns,
          fk.references.table,
          fk.references.columns,
          fk.onDelete ?? "NO ACTION",
          fk.onUpdate ?? "NO ACTION",
          snapshot.dialect,
        ),
      );
  }
  return schema;
}

function foreignKey(
  columns: readonly string[],
  target: string,
  refs: readonly string[],
  del: string,
  upd: string,
  dialect: DatabaseDialect,
) {
  const action = (v: string) =>
    dialect === "mysql" && v === "RESTRICT" ? "NO ACTION" : v;
  return (
    list(columns.map(id)) +
    " REFERENCES " +
    id(target) +
    list(refs.map(id)) +
    " ON DELETE " +
    action(del) +
    " ON UPDATE " +
    action(upd)
  );
}

function enumDescription(
  name: string,
  values: readonly string[],
  array: boolean,
) {
  return (
    "ENUM " +
    JSON.stringify(name) +
    (array ? "[] " : " ") +
    JSON.stringify(values)
  );
}

function columnText(row: Row, mysql: boolean) {
  const type =
    row.enum_name == null
      ? physicalType(String(row.typ))
      : enumDescription(
          String(row.enum_name),
          JSON.parse(String(row.enum_labels)),
          row.enum_array === true,
        );
  let def = row.def == null ? null : String(row.def);
  let extra = "";
  if (mysql) {
    const flags = String(row.extra);
    if (flags.includes("auto_increment")) extra = " AUTO INCREMENT";
    const uuidDefault =
      type === "BINARY(16)" &&
      flags.includes("DEFAULT_GENERATED") &&
      /^unhex\((?:_\w+)?\\?'([a-f0-9]{32})\\?'\)$/i.exec(def ?? "");
    if (uuidDefault) def = uuidDefault[1].toLowerCase();
    else if (flags.includes("DEFAULT_GENERATED") && def !== null) {
      extra += " DEFAULT EXPRESSION " + def;
      def = null;
    }
    const other = flags.replace(/auto_increment|DEFAULT_GENERATED/g, "").trim();
    if (other) extra += " " + other;
  } else {
    if (row.identity_mode === "d") extra = " AUTO INCREMENT";
    if (row.identity_mode === "a") extra = " GENERATED ALWAYS AS IDENTITY";
    if (row.owned_serial === true) {
      extra = " SERIAL";
      def = null;
    } else if (def === "now()" || def === "CURRENT_TIMESTAMP") {
      extra += " DEFAULT CURRENT_TIMESTAMP";
      def = null;
    }
    if (row.generated) extra += " GENERATED";
    if (def !== null) {
      // pg_get_expr renders typed SQL literals with casts and doubled quotes.
      const literal = /^'((?:[^']|'')*)'(?:::[\w ().,"]+)?$/s.exec(def);
      if (literal) def = literal[1].replaceAll("''", "'");
      else if (/^NULL(?:::.*)?$/i.test(def)) def = null;
      else if (!/^(true|false|-?\d+(?:\.\d+)?)$/i.test(def)) {
        extra += " DEFAULT EXPRESSION " + def;
        def = null;
      }
    }
  }
  return (
    type +
    (row.nullable === "YES" ? " NULL" : " NOT NULL") +
    extra +
    formatDefault(def, type)
  );
}

async function actualSchema(
  session: Pick<SQLTransaction, "dialect" | "rawQuery">,
  expected: Schema,
  snapshot: SchemaSnapshot,
  legacyHistoryTable?: string,
): Promise<Schema> {
  const columns = new Map(snapshot.tables.map((t) => [t.name, t.columns]));
  const mysql = session.dialect === "mysql";
  const catalog = mysql ? mysqlCatalog : postgresCatalog;
  const schema: Schema = new Map();
  const tables = await session.rawQuery(catalog.tables);
  // Unspecified text options are inherited and are not managed by the snapshot.
  const readTextOptions = (
    row: Row,
    parts: Map<string, string>,
    prefix: string,
  ) => {
    const managed = expected.get(String(row.tbl));
    if (managed?.has(prefix + " charset"))
      parts.set(prefix + " charset", String(row.charset));
    if (managed?.has(prefix + " collation"))
      parts.set(prefix + " collation", String(row.coll));
  };
  for (const row of tables) {
    if (row.tbl === historyTable || row.tbl === legacyHistoryTable) continue;
    const parts = new Map<string, string>();
    schema.set(String(row.tbl), parts);
    if (mysql) readTextOptions(row, parts, "default");
  }
  for (const row of await session.rawQuery(catalog.columns)) {
    const parts = schema.get(String(row.tbl));
    if (!parts) continue;
    const key = "column " + id(String(row.col));
    parts.set(key, columnText(row, mysql));
    if (mysql) readTextOptions(row, parts, key);
  }
  for (const rows of groups(await session.rawQuery(catalog.indexes), "idx")) {
    const first = rows[0];
    const primary = mysql ? first.idx === "PRIMARY" : first.pk;
    const columns = rows.map((row) => {
      if (mysql)
        return (
          (row.col == null ? String(row.expr) : id(String(row.col))) +
          (row.prefix_len ? "(" + row.prefix_len + ")" : "") +
          (row.ordering === "D" ? " DESC" : "")
        );
      const name = row.col == null ? String(row.part) : id(String(row.col));
      const flags = Number(row.flags);
      return (
        (row.included ? "INCLUDE " : "") +
        name +
        (flags & 1 ? " DESC" : "") +
        (flags & 2 ? " NULLS FIRST" : "")
      );
    });
    const desc =
      (primary
        ? ""
        : (Number(first.nonuniq) ? "" : "UNIQUE ") +
          String(first.method).toUpperCase() +
          " ") +
      list(columns) +
      (first.predicate ? " WHERE " + first.predicate : "") +
      (first.visible === "NO" ? " INVISIBLE" : "") +
      (first.valid === false ? " INVALID" : "");
    schema
      .get(String(first.tbl))
      ?.set(primary ? "primary key" : "index " + id(String(first.idx)), desc);
  }
  for (const row of await session.rawQuery(catalog.checks)) {
    const parts = schema.get(String(row.tbl));
    if (!parts) continue;
    let expression = catalogCheck(String(row.expr), session.dialect);
    try {
      expression = checkDescription(
        expression,
        session.dialect,
        columns.get(String(row.tbl)) ?? {},
      );
    } catch {
      // Report unmanaged expressions even if their syntax is outside the snapshot format.
    }
    parts.set(
      "check " + id(String(row.name)),
      expression +
        (!Number(row.enforced) ? " NOT ENFORCED" : "") +
        (row.valid === false ? " NOT VALID" : "") +
        (row.no_inherit ? " NO INHERIT" : ""),
    );
  }
  const actions: Record<string, string> = {
    a: "NO ACTION",
    r: "RESTRICT",
    c: "CASCADE",
    n: "SET NULL",
    d: "SET DEFAULT",
  };
  for (const rows of groups(
    await session.rawQuery(catalog.foreignKeys),
    "fk",
  )) {
    const first = rows[0];
    schema.get(String(first.tbl))?.set(
      "foreign key " + id(String(first.fk)),
      foreignKey(
        rows.map((row) => String(row.col)),
        String(first.target),
        rows.map((row) => String(row.refcol)),
        actions[String(first.del)] ?? String(first.del),
        actions[String(first.upd)] ?? String(first.upd),
        session.dialect,
      ),
    );
  }
  return schema;
}

export async function schemaDifferences(
  session: Pick<SQLTransaction, "dialect" | "rawQuery">,
  snapshot: SchemaSnapshot,
  legacyHistoryTable?: string,
): Promise<string[]> {
  const expected = expectedSchema(snapshot);
  const actual = await actualSchema(
    session,
    expected,
    snapshot,
    legacyHistoryTable,
  );
  const differences: string[] = [];
  const names = (
    a: Map<string, unknown> | undefined,
    b: Map<string, unknown> | undefined,
  ) => [...new Set([...(a?.keys() ?? []), ...(b?.keys() ?? [])])].sort();
  for (const table of names(expected, actual)) {
    const before = expected.get(table),
      after = actual.get(table);
    if (!before || !after)
      differences.push(
        "table " +
          id(table) +
          ": expected " +
          (before ? "present" : "<absent>") +
          ", actual " +
          (after ? "present" : "<absent>"),
      );
    for (const part of names(before, after)) {
      const left = before?.get(part),
        right = after?.get(part);
      if (left !== right)
        differences.push(
          id(table) +
            "." +
            part +
            ": expected " +
            (left ?? "<absent>") +
            ", actual " +
            (right ?? "<absent>"),
        );
    }
  }
  return differences;
}
