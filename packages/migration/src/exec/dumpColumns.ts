import type { QueryResponse } from "@kataori/db";
import { type Column, column } from "@kataori/db/schema";

type Row = QueryResponse[number];

function scalar(type: string, row: Row, mysql: boolean): Column<unknown> {
  if (!mysql && type.endsWith("[]"))
    return column.array(scalar(type.slice(0, -2), row, mysql));
  if (row.enum_name != null)
    return column.enum(
      String(row.enum_name),
      JSON.parse(String(row.enum_labels)),
    );
  if (mysql && type.startsWith("enum(")) {
    // MySQL stores the labels inline and has no enum type name.
    const labels = type.slice(5, -1);
    if (!/^'(?:[^'\\]|'')*'(?:,'(?:[^'\\]|'')*')*$/s.test(labels))
      throw new Error("Unsupported enum labels");
    return column.enum(
      String(row.col),
      Array.from(labels.matchAll(/'((?:[^']|'')*)'/gs), (m) =>
        m[1].replaceAll("''", "'"),
      ),
    );
  }
  if (mysql) {
    const integer =
      /^(tinyint|smallint|mediumint|int|bigint)(?:\(\d+\))? unsigned$/.exec(
        type,
      );
    if (integer) {
      const kind =
        integer[1] === "int"
          ? "integer"
          : (integer[1] as "tinyint" | "smallint" | "mediumint" | "bigint");
      return column[kind]({ unsigned: true });
    }
    if (type === "mediumint") return column.mediumint();
  } else {
    const char = /^character\((\d+)\)$/.exec(type);
    if (char) return column.char(Number(char[1]));
    const time = /^time(?:\(([0-6])\))? without time zone$/.exec(type);
    if (time)
      return column.time(time[1] === undefined ? undefined : Number(time[1]));
    if (type === "date") return column.date();
    if (type === "real") return column.real();
    if (type === "double precision") return column.doublePrecision();
  }
  const varchar = /^(?:character varying|varchar)\((\d+)\)$/.exec(type);
  if (varchar) return column.varchar(Number(varchar[1]));
  const decimal = /^(?:numeric|decimal)\((\d+),\s*(\d+)\)$/.exec(type);
  if (decimal) return column.decimal(Number(decimal[1]), Number(decimal[2]));
  switch (type) {
    case "tinyint":
      return column.tinyint();
    case "smallint":
      return column.smallint();
    case "int":
    case "integer":
      return column.integer();
    case "bigint":
      return column.bigint();
    case "binary(16)":
    case "uuid":
      return column.uuid();
    case "tinyint(1)":
    case "boolean":
      return column.boolean();
    case "text":
      return column.text();
    case "datetime(6)":
    case "timestamp(6) without time zone":
    case "timestamp without time zone":
      return column.timestamp();
    case "timestamp(6) with time zone":
    case "timestamp with time zone":
      return column.timestamptz();
    case "jsonb":
      return column.jsonb();
    default:
      throw new Error("Unsupported column type: " + type);
  }
}

export function dumpColumn(row: Row, mysql: boolean): Column<unknown> {
  let col = scalar(String(row.typ), row, mysql);
  if (row.generated || row.custom_collation || Number(row.dimensions) > 1)
    throw new Error(
      "Unsupported generated column, collation or array dimensions",
    );
  let value = row.def == null ? undefined : String(row.def);
  if (mysql) {
    const flags = String(row.extra ?? "");
    const uuid =
      col.definition.kind === "uuid" &&
      /^unhex\((?:_\w+)?\\?'([a-f0-9]{32})\\?'\)$/i.exec(value ?? "");
    if (uuid)
      value = uuid[1].replace(
        /^(........)(....)(....)(....)(............)$/,
        "$1-$2-$3-$4-$5",
      );
    const remaining = flags.replace("auto_increment", "");
    if ((uuid ? remaining.replace("DEFAULT_GENERATED", "") : remaining).trim())
      throw new Error("Unsupported column attributes: " + flags);
    if (flags.includes("auto_increment")) col = col.autoIncrement();
    if (row.charset != null) col = col.charset(String(row.charset));
    if (row.coll != null) col = col.collation(String(row.coll));
  } else {
    if (row.identity_mode === "d") col = col.autoIncrement();
    else if (row.identity_mode === "a") col = col.autoIncrement("always");
    else if (row.identity_mode) throw new Error("Unsupported identity mode");
    if (row.owned_serial === true) {
      col = col.autoIncrement("serial");
      value = undefined;
    } else if (value === "now()" || value === "CURRENT_TIMESTAMP") {
      col = col.defaultNow();
      value = undefined;
    }
    if (value !== undefined) {
      const literal = /^'((?:[^']|'')*)'(?:::[\w ().,"]+)?$/s.exec(value);
      if (literal) value = literal[1].replaceAll("''", "'");
      else if (/^NULL(?:::.*)?$/i.test(value)) value = undefined;
      else if (!/^(?:true|false|-?\d+(?:\.\d+)?)$/i.test(value))
        throw new Error("Unsupported default expression");
    }
  }
  if (row.nullable === "YES") col = col.nullable();
  if (value !== undefined) {
    const kind = col.definition.kind;
    if (kind === "boolean") {
      if (!["false", "true", "0", "1"].includes(value))
        throw new Error("Unsupported boolean default");
      col = col.default(value === "true" || value === "1");
    } else if (
      [
        "tinyint",
        "smallint",
        "mediumint",
        "integer",
        "real",
        "doublePrecision",
      ].includes(kind)
    )
      col = col.default(Number(value));
    else col = col.default(value);
  }
  if (row.comment_text) col = col.comment(String(row.comment_text));
  return col;
}
