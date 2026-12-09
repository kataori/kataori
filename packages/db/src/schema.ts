import { parse as parseArray } from "postgres-array";
import type { SqlValueType } from "./connectors/dbClient.js";
import type { DatabaseDialect } from "./dialect.js";
import { encodeValue } from "./schema/encodeValue.js";
import { decodeUuid, uuid } from "./uuid.js";

export { decodeUuid, encodeUuid, parseUuid, uuid } from "./uuid.js";

/** Physical database definitions shared by entities and migration generation. */
export type ColumnKind =
  | "enum"
  | "jsonb"
  | "array"
  | "timestamptz"
  | "uuid"
  | "mediumint"
  | "char"
  | "date"
  | "time"
  | "real"
  | "doublePrecision"
  | "smallint"
  | "tinyint"
  | "integer"
  | "bigint"
  | "varchar"
  | "text"
  | "boolean"
  | "decimal"
  | "timestamp";
export type ColumnDefault = string | number | boolean | null;
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

/** MySQL text settings for table defaults and individual string columns. */
export type MysqlTextOptions = {
  readonly charset?: string;
  readonly collation?: string;
};

function mysqlTextName(name: string) {
  assertSchemaName(name);
  const value = name.toLowerCase();
  if (value === "binary" || value === "default")
    throw new Error("Use a named MySQL text character set or collation");
  return value.replace(/^utf8(?=_|$)/, "utf8mb3");
}

function mysqlTextOptions({
  charset,
  collation,
}: MysqlTextOptions): MysqlTextOptions {
  return {
    ...(charset === undefined ? {} : { charset: mysqlTextName(charset) }),
    ...(collation === undefined ? {} : { collation: mysqlTextName(collation) }),
  };
}

export type ColumnDefinition = MysqlTextOptions & {
  readonly kind: ColumnKind;
  readonly nullable: boolean;
  readonly autoIncrement: boolean;
  readonly unsigned?: true;
  readonly defaultNow?: true;
  readonly generation?: "serial" | "always";
  readonly enumName?: string;
  readonly values?: readonly string[];
  readonly element?: ColumnDefinition;
  readonly length?: number;
  readonly precision?: number;
  readonly scale?: number;
  readonly default?: ColumnDefault;
};

export class Column<Value> {
  declare readonly valueType: Value;
  readonly definition: ColumnDefinition;
  constructor(
    definition: ColumnDefinition,
    private readonly decode: (value: unknown) => Value,
    readonly createDefault?: () => Value,
    readonly commentText?: string,
  ) {
    if (commentText !== undefined && typeof commentText !== "string")
      throw new TypeError("Column comment must be a string");
    this.definition = Object.freeze({ ...definition });
    Object.freeze(this);
  }
  /** Generate a value before create when the caller needs to retain its ID. */
  generate(): Value {
    if (!this.createDefault)
      throw new Error("Column does not define an application generator");
    return this.parse(this.createDefault());
  }
  parse(value: unknown): Value {
    return this.decode(value);
  }
  /** Encode a logical value for a SQL parameter in the target dialect. */
  encode(
    value: Value,
    dialect: DatabaseDialect = "mysql",
  ): SqlValueType | Buffer {
    return encodeValue(this.definition, this.parse(value), dialect);
  }
  /** Plain text for generated schema documentation. */
  comment(text: string): Column<Value> {
    return new Column(this.definition, this.decode, this.createDefault, text);
  }
  charset(name: string): Column<Value> {
    return this.withTextOptions({ charset: mysqlTextName(name) });
  }
  collation(name: string): Column<Value> {
    return this.withTextOptions({ collation: mysqlTextName(name) });
  }
  private withTextOptions(options: MysqlTextOptions): Column<Value> {
    if (!["varchar", "text", "enum"].includes(this.definition.kind))
      throw new Error(
        "MySQL text options require a varchar, text or enum column",
      );
    return new Column(
      { ...this.definition, ...options },
      this.decode,
      this.createDefault,
      this.commentText,
    );
  }
  nullable(): Column<Value | null> {
    return new Column(
      { ...this.definition, nullable: true },
      (value) => (value === null ? null : this.parse(value)),
      this.createDefault,
      this.commentText,
    );
  }
  default(value: Value & ColumnDefault): Column<Value> {
    if (
      ["jsonb", "array"].includes(this.definition.kind) &&
      !(value === null && this.definition.nullable)
    )
      throw new Error("Structured defaults require a custom SQL migration");
    if (this.definition.defaultNow)
      throw new Error("Column already has a current-time default");
    const parsed = this.parse(value);
    if (
      parsed !== null &&
      !["string", "number", "boolean"].includes(typeof parsed)
    )
      throw new Error("Default must be a SQL literal");
    if (typeof parsed === "number" && !Number.isFinite(parsed))
      throw new Error("Default must be finite");
    return new Column(
      { ...this.definition, default: parsed as ColumnDefault },
      (value) => this.parse(value),
      undefined,
      this.commentText,
    );
  }
  /** Use the database transaction's current timestamp as the PostgreSQL default. */
  defaultNow(): Column<Value> {
    if (
      !["date", "time", "timestamp", "timestamptz"].includes(
        this.definition.kind,
      ) ||
      this.definition.default !== undefined
    )
      throw new Error(
        "defaultNow requires a temporal column without a literal default",
      );
    return new Column(
      { ...this.definition, defaultNow: true },
      this.decode,
      undefined,
      this.commentText,
    );
  }
  autoIncrement(generation?: "serial" | "always"): Column<Value> {
    if (
      generation !== undefined &&
      generation !== "serial" &&
      generation !== "always"
    )
      throw new Error("Invalid PostgreSQL generation mode");
    if (
      !["tinyint", "smallint", "mediumint", "integer", "bigint"].includes(
        this.definition.kind,
      )
    )
      throw new Error("autoIncrement requires an integer column");
    return new Column(
      {
        ...this.definition,
        autoIncrement: true,
        ...(generation && { generation }),
      },
      (value) => this.parse(value),
      undefined,
      this.commentText,
    );
  }
}

function invalid(kind: string): never {
  throw new TypeError(`Invalid ${kind} column value`);
}
function positive(value: number, max: number, label: string) {
  if (!Number.isInteger(value) || value < 1 || value > max)
    throw new Error(`Invalid ${label}`);
}
function make<Value>(
  kind: ColumnKind,
  decode: (value: unknown) => Value,
  extra: Partial<ColumnDefinition> = {},
) {
  return new Column<Value>(
    { kind, nullable: false, autoIncrement: false, ...extra },
    decode,
  );
}
const stringValue = (value: unknown) =>
  typeof value === "string" ? value : invalid("string");
function integerColumn(
  kind: "tinyint" | "smallint" | "mediumint" | "integer",
  bits: number,
  { unsigned = false }: { unsigned?: boolean } = {},
): Column<number> {
  return make(
    kind,
    (value) =>
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= (unsigned ? 0 : -(2 ** (bits - 1))) &&
      value < 2 ** (unsigned ? bits : bits - 1)
        ? value
        : invalid(kind),
    unsigned ? { unsigned: true } : {},
  );
}
function floatingValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : invalid("floating point");
}
function parseJson(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return Array.from(value, parseJson);
  if (
    typeof value === "object" &&
    value !== null &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, parseJson(item)]),
    );
  return invalid("jsonb");
}

export const column = {
  jsonb: () => make("jsonb", parseJson),
  timestamptz: () =>
    make("timestamptz", (value) => {
      if (value instanceof Date && Number.isFinite(value.getTime()))
        return value.toISOString();
      if (
        typeof value === "string" &&
        /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/.test(
          value,
        )
      ) {
        const iso = value.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00");
        if (Number.isFinite(Date.parse(iso))) return value;
      }
      return invalid("timestamptz");
    }),
  enum: <const Labels extends readonly string[]>(
    name: string,
    labels: Labels,
  ) => {
    assertSchemaName(name);
    if (
      !Array.isArray(labels) ||
      !labels.length ||
      new Set(labels).size !== labels.length ||
      Array.from(labels).some(
        (label) => typeof label !== "string" || /[\0\\]/.test(label),
      )
    )
      throw new Error("Invalid enum labels");
    const values = Object.freeze([...labels]);
    const allowed = new Set(values);
    return make(
      "enum",
      (value): Labels[number] =>
        typeof value === "string" && allowed.has(value) ? value : invalid(name),
      { enumName: name, values },
    );
  },
  array: <Value>(element: Column<Value>): Column<Value[]> => {
    const d = element.definition;
    if (
      d.kind === "array" ||
      d.nullable ||
      d.default !== undefined ||
      d.defaultNow ||
      d.autoIncrement ||
      element.createDefault
    )
      throw new Error("Array elements must be plain non-null scalar columns");
    return make(
      "array",
      (value) => {
        // PostgreSQL drivers return user-defined enum arrays as array literals.
        if (
          d.kind === "enum" &&
          typeof value === "string" &&
          value.startsWith("{") &&
          value.endsWith("}")
        )
          value = parseArray(value);
        if (!Array.isArray(value)) return invalid("array");
        return Array.from(value, (item) => element.parse(item));
      },
      { element: d },
    );
  },
  /** UUID reference column without automatic generation. */
  uuid: () =>
    new Column<string>(
      { kind: "uuid", nullable: false, autoIncrement: false },
      decodeUuid,
    ),
  /** Application-side default, evaluated independently for each inserted row. */
  uuidv4: () =>
    new Column<string>(
      { kind: "uuid", nullable: false, autoIncrement: false },
      decodeUuid,
      uuid.v4,
    ),
  uuidv7: () =>
    new Column<string>(
      { kind: "uuid", nullable: false, autoIncrement: false },
      decodeUuid,
      uuid.v7,
    ),
  tinyint: (options?: { unsigned?: boolean }) =>
    integerColumn("tinyint", 8, options),
  smallint: (options?: { unsigned?: boolean }) =>
    integerColumn("smallint", 16, options),
  mediumint: (options?: { unsigned?: boolean }) =>
    integerColumn("mediumint", 24, options),
  integer: (options?: { unsigned?: boolean }) =>
    integerColumn("integer", 32, options),
  /** Decimal strings preserve 64-bit integers without JavaScript precision loss. */
  bigint: ({ unsigned = false }: { unsigned?: boolean } = {}) =>
    make(
      "bigint",
      (value) => {
        if (typeof value === "bigint") value = value.toString();
        if (typeof value === "number" && Number.isSafeInteger(value))
          value = String(value);
        if (typeof value !== "string" || !/^-?\d+$/.test(value))
          return invalid("bigint");
        const integer = BigInt(value);
        if (
          integer < (unsigned ? 0n : -9223372036854775808n) ||
          integer > (unsigned ? 18446744073709551615n : 9223372036854775807n)
        )
          return invalid("bigint");
        return integer.toString();
      },
      unsigned ? { unsigned: true } : {},
    ),
  char: (length: number) => {
    positive(length, 10485760, "char length");
    return make(
      "char",
      (value) =>
        typeof value === "string" && [...value].length <= length
          ? value
          : invalid("char"),
      { length },
    );
  },
  date: () => make("date", stringValue),
  time: (precision?: number) => {
    if (
      precision !== undefined &&
      (!Number.isInteger(precision) || precision < 0 || precision > 6)
    )
      throw new Error("Invalid time precision");
    return make(
      "time",
      stringValue,
      precision === undefined ? {} : { precision },
    );
  },
  real: () => make("real", floatingValue),
  doublePrecision: () => make("doublePrecision", floatingValue),
  varchar: (length: number) => {
    positive(length, 65535, "varchar length");
    return make(
      "varchar",
      (value) => {
        const result = stringValue(value);
        return [...result].length <= length ? result : invalid("varchar");
      },
      { length },
    );
  },
  text: () => make("text", stringValue),
  boolean: () =>
    make("boolean", (value) => {
      if (value === true || value === 1) return true;
      if (value === false || value === 0) return false;
      return invalid("boolean");
    }),
  /** Numbers are deliberately rejected: a driver must preserve DECIMAL as text. */
  decimal: (precision: number, scale: number) => {
    positive(precision, 65, "decimal precision");
    if (
      !Number.isInteger(scale) ||
      scale < 0 ||
      scale > Math.min(precision, 30)
    )
      throw new Error("Invalid decimal scale");
    return make(
      "decimal",
      (value) => {
        if (typeof value !== "string" || !/^-?\d+(\.\d+)?$/.test(value))
          return invalid("decimal");
        const [whole, fraction = ""] = value.replace(/^-/, "").split(".");
        if (
          whole.replace(/^0+/, "").length > precision - scale ||
          fraction.length > scale
        )
          return invalid("decimal");
        return value;
      },
      { precision, scale },
    );
  },
  /** Uses TIMESTAMP WITHOUT TIME ZONE / DATETIME. Keep the driver timezone consistent. */
  timestamp: () =>
    make("timestamp", (value) => {
      if (value instanceof Date && Number.isFinite(value.getTime()))
        return value.toISOString();
      if (
        typeof value === "string" &&
        /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(value)
      )
        return value;
      return invalid("timestamp");
    }),
};

export type ColumnMap = Readonly<Record<string, Column<unknown>>>;
export type ColumnValues<
  Columns extends Readonly<Record<string, { readonly valueType: unknown }>>,
> = { [Key in keyof Columns]: Columns[Key]["valueType"] };
export type IndexDefinition<Key extends string = string> = {
  readonly columns: readonly Key[];
  readonly unique?: boolean;
};
/** Actions supported by both MySQL and PostgreSQL. */
export type ForeignKeyAction =
  | "NO ACTION"
  | "RESTRICT"
  | "CASCADE"
  | "SET NULL";
export type ForeignKeyDefinition<Key extends string = string> = {
  readonly columns: readonly Key[];
  readonly references: {
    readonly table: string;
    readonly columns: readonly string[];
  };
  readonly onDelete?: ForeignKeyAction;
  readonly onUpdate?: ForeignKeyAction;
};
export type Table<
  Columns extends ColumnMap = ColumnMap,
  Keys extends readonly string[] = readonly string[],
> = MysqlTextOptions & {
  readonly name: string;
  readonly comment?: string;
  readonly columns: Columns;
  readonly primaryKey: Keys;
  readonly checks?: Readonly<Record<string, string>>;
  readonly foreignKeys: Readonly<
    Record<string, ForeignKeyDefinition<Extract<keyof Columns, string>>>
  >;
  readonly indexes: Readonly<
    Record<string, IndexDefinition<Extract<keyof Columns, string>>>
  >;
};
export function assertSchemaName(value: string): void {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ||
    value.length > 63
  )
    throw new Error(`Invalid schema identifier: ${String(value)}`);
}
export function table<
  const Columns extends ColumnMap,
  const Keys extends readonly Extract<keyof Columns, string>[] = readonly [],
>(
  name: string,
  columns: Columns,
  options: MysqlTextOptions & {
    /** Plain text for generated schema documentation. */
    comment?: string;
    primaryKey?: Keys;
    /** Named SQL predicates evaluated by the database on each row. */
    checks?: Readonly<Record<string, string>>;
    foreignKeys?: Readonly<
      Record<string, ForeignKeyDefinition<Extract<keyof Columns, string>>>
    >;
    indexes?: Readonly<
      Record<string, IndexDefinition<Extract<keyof Columns, string>>>
    >;
  } = {},
): Table<Columns, Keys> {
  assertSchemaName(name);
  if (options.comment !== undefined && typeof options.comment !== "string")
    throw new TypeError("Table comment must be a string");
  const names = Object.keys(columns);
  if (!names.length) throw new Error("A table requires columns");
  const keys: string[] = [...(options.primaryKey ?? [])];
  const validateKeys = (values: readonly string[]) => {
    if (
      !values.length ||
      new Set(values).size !== values.length ||
      values.some((key) => !Object.hasOwn(columns, key))
    )
      throw new Error("Invalid index or primary key columns");
  };
  if (keys.length) validateKeys(keys);
  for (const key of names) {
    assertSchemaName(key);
    const item = columns[key];
    if (!(item instanceof Column)) throw new Error(`Invalid column: ${key}`);
    if (keys.includes(key) && item.definition.nullable)
      throw new Error("Primary keys cannot be nullable");
    if (
      item.definition.autoIncrement &&
      (item.definition.nullable || item.definition.default !== undefined)
    )
      throw new Error(
        "autoIncrement requires a non-null integer without a default",
      );
  }
  if (
    options.checks !== undefined &&
    (!options.checks ||
      typeof options.checks !== "object" ||
      Array.isArray(options.checks))
  )
    throw new Error("Invalid table checks");
  const checks = Object.fromEntries(
    Object.entries(options.checks ?? {})
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, expression]) => {
        assertSchemaName(name);
        if (typeof expression !== "string" || !expression.trim())
          throw new Error("Invalid CHECK expression: " + name);
        return [name, expression.trim()];
      }),
  );
  const indexes = Object.fromEntries(
    Object.entries(options.indexes ?? {}).map(([key, index]) => {
      assertSchemaName(key);
      validateKeys(index.columns);
      return [
        key,
        Object.freeze({
          columns: Object.freeze([...index.columns]),
          unique: index.unique === true,
        }),
      ];
    }),
  );
  const foreignKeys = Object.fromEntries(
    Object.entries(options.foreignKeys ?? {}).map(([key, foreignKey]) => {
      assertSchemaName(key);
      validateKeys(foreignKey.columns);
      assertSchemaName(foreignKey.references.table);
      const target = foreignKey.references.columns;
      if (
        !Array.isArray(target) ||
        target.length !== foreignKey.columns.length ||
        new Set(target).size !== target.length
      )
        throw new Error("Invalid foreign key reference columns");
      for (const name of target) assertSchemaName(name);
      const onDelete = foreignKey.onDelete ?? "NO ACTION";
      const onUpdate = foreignKey.onUpdate ?? "NO ACTION";
      for (const action of [onDelete, onUpdate]) {
        if (!["NO ACTION", "RESTRICT", "CASCADE", "SET NULL"].includes(action))
          throw new Error("Invalid foreign key action");
        if (
          action === "SET NULL" &&
          foreignKey.columns.some((name) => !columns[name].definition.nullable)
        )
          throw new Error("SET NULL requires nullable foreign key columns");
      }
      return [
        key,
        Object.freeze({
          columns: Object.freeze([...foreignKey.columns]),
          references: Object.freeze({
            table: foreignKey.references.table,
            columns: Object.freeze([...target]),
          }),
          onDelete,
          onUpdate,
        }),
      ];
    }),
  );
  return Object.freeze({
    name,
    ...mysqlTextOptions(options),
    ...(options.comment === undefined ? {} : { comment: options.comment }),
    columns: Object.freeze({ ...columns }),
    primaryKey: Object.freeze(keys) as unknown as Keys,
    ...(Object.keys(checks).length && { checks: Object.freeze(checks) }),
    indexes: Object.freeze(indexes),
    foreignKeys: Object.freeze(foreignKeys),
  });
}
