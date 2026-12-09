import type { SqlGenerator, SqlParameter } from "@kataori/db";
import { QExpr as qe } from "@kataori/db";

type NullPlacement = "first" | "last";
type Direction = "ASC" | "DESC";

export type CursorOrder<
  Field extends string = string,
  Column extends string = string,
> = (
  | { readonly column: Column; readonly field?: never }
  | { readonly field: Field; readonly column?: never }
) & { readonly direction?: Direction; readonly nulls?: NullPlacement };

export type SqlOrder = {
  expression: string;
  direction: Direction;
  aggregate?: boolean;
  nulls?: NullPlacement;
};

export function cursorOrder(
  orderBy: readonly CursorOrder[],
  primaryKey: readonly string[],
  fallback: Direction,
): (CursorOrder & { direction: Direction })[] {
  if (!Array.isArray(orderBy) || !orderBy.length)
    throw new TypeError(
      "orderBy requires at least one root column or aggregate field",
    );
  const seen = new Set<string>();
  const seenFields = new Set<string>();
  const order = orderBy.map((entry: CursorOrder) => {
    const { column, field, direction = fallback } = entry;
    const name = field ?? column;
    const names = field === undefined ? seen : seenFields;
    if (
      (field !== undefined && column !== undefined) ||
      typeof name !== "string" ||
      !name.trim() ||
      name.includes(".") ||
      name.includes("\0") ||
      names.has(name)
    )
      throw new TypeError(
        "orderBy requires distinct unqualified DB columns or aggregate fields",
      );
    if (direction !== "ASC" && direction !== "DESC")
      throw new TypeError("Invalid cursor direction");
    if (
      entry.nulls !== undefined &&
      entry.nulls !== "first" &&
      entry.nulls !== "last"
    )
      throw new TypeError("Invalid cursor NULL placement");
    const placement = entry.nulls === undefined ? {} : { nulls: entry.nulls };
    names.add(name);
    return field === undefined
      ? { column: name, direction, ...placement }
      : { field, direction, ...placement };
  });
  const direction = order[order.length - 1].direction;
  return [
    ...order,
    ...primaryKey
      .filter((column) => !seen.has(column))
      .map((column) => ({ column, direction })),
  ];
}

function invalidCursor(): never {
  throw new TypeError("Invalid page cursor for this entity or direction");
}

function encodeValue(value: unknown) {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return value;
  if (typeof value === "bigint") return ["bigint", String(value)];
  if (Buffer.isBuffer(value)) return ["bytes", value.toString("base64url")];
  if (value instanceof Date) return ["date", value.toISOString()];
  throw new TypeError("Unsupported cursor key value");
}

function decodeValue(value: unknown): SqlParameter {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return value;
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    typeof value[1] !== "string"
  )
    return invalidCursor();
  const [kind, text] = value;
  if (kind === "bigint" && /^-?\d+$/.test(text)) return BigInt(text);
  if (kind === "bytes") {
    const bytes = Buffer.from(text, "base64url");
    if (bytes.toString("base64url") === text) return bytes;
  }
  if (kind === "date") {
    const date = new Date(text);
    if (Number.isFinite(date.getTime()) && date.toISOString() === text)
      return date;
  }
  return invalidCursor();
}

/** Values are opaque to callers. Authorization and filters are applied anew on each page. */
export function pageCursor(
  entity: string,
  columns: readonly (string | readonly ["field", string])[],
  direction: Direction | Direction[],
  nulls?: readonly (NullPlacement | undefined)[],
) {
  const header = JSON.stringify([
    Array.isArray(direction) ? 2 : 1,
    entity,
    columns,
    direction,
    ...(nulls?.some(Boolean) ? [nulls] : []),
  ]);
  return {
    encode(key: unknown[]) {
      // MySQL may report an integer MAX as INT or BIGINT depending on the page plan.
      const values = key.map((value, index) => {
        if (
          Array.isArray(columns[index]) &&
          typeof value === "bigint" &&
          Number.isSafeInteger(Number(value))
        )
          return Number(value);
        return encodeValue(value);
      });
      return Buffer.from(JSON.stringify([header, values])).toString(
        "base64url",
      );
    },
    decode(cursor: string) {
      if (typeof cursor !== "string" || !cursor) return invalidCursor();
      const bytes = Buffer.from(cursor, "base64url");
      if (bytes.toString("base64url") !== cursor) return invalidCursor();
      let data: unknown;
      try {
        data = JSON.parse(bytes.toString("utf8"));
      } catch {
        return invalidCursor();
      }
      if (
        !Array.isArray(data) ||
        data.length !== 2 ||
        data[0] !== header ||
        !Array.isArray(data[1]) ||
        data[1].length !== columns.length
      )
        return invalidCursor();
      if (!Array.isArray(direction) && data[1].includes(null))
        return invalidCursor();
      return data[1].map(decodeValue);
    },
  };
}

export function cursorPredicate(
  alias: string,
  columns: readonly string[],
  direction: Direction,
  key: SqlParameter[],
) {
  // Both supported dialects compare row constructors lexicographically in column order.
  return qe.tupleCompare(
    columns.map((column) => qe.field(alias, column)),
    direction === "ASC" ? ">" : "<",
    key,
  );
}

function nativeNullsFirst(sql: SqlGenerator, direction: Direction) {
  return sql.dialect === "mysql" ? direction === "ASC" : direction === "DESC";
}

export function orderTerm(
  sql: SqlGenerator,
  { expression, direction, nulls }: SqlOrder,
) {
  const term = expression + " " + direction;
  if (!nulls || (nulls === "first") === nativeNullsFirst(sql, direction))
    return term;
  if (sql.dialect === "postgres") return term + " NULLS " + nulls.toUpperCase();
  return (
    "(" +
    expression +
    " IS NULL) " +
    (nulls === "first" ? "DESC" : "ASC") +
    ", " +
    term
  );
}

/** Seek using the same NULL placement as ORDER BY. */
export function orderedPredicate(
  sql: SqlGenerator,
  order: readonly SqlOrder[],
  key: SqlParameter[],
) {
  const equal: string[] = [];
  const terms: string[] = [];
  order.forEach(({ expression: field, direction, nulls }, i) => {
    const value = key[i];
    const ascending = direction === "ASC";
    const nullsFirst = nulls
      ? nulls === "first"
      : nativeNullsFirst(sql, direction);
    if (value === null) {
      if (nullsFirst)
        terms.push([...equal, field + " IS NOT NULL"].join(" AND "));
      equal.push(field + " IS NULL");
    } else {
      const literal = sql.escape(value);
      const comparison = field + (ascending ? " > " : " < ") + literal;
      const beyond = nullsFirst
        ? comparison
        : "(" + comparison + " OR " + field + " IS NULL)";
      terms.push([...equal, beyond].join(" AND "));
      equal.push(field + " = " + literal);
    }
  });
  return qe.raw(
    "(" +
      (terms.length
        ? terms.map((term) => "(" + term + ")").join(" OR ")
        : "1=0") +
      ")",
  );
}
