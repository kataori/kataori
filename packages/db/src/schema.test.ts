import { column, table } from "./schema.js";

test("schema builders are immutable and preserve exact numeric values", () => {
  const original = column.varchar(20);
  const optional = original.nullable().default(null);
  expect(original.definition).toEqual({
    kind: "varchar",
    length: 20,
    nullable: false,
    autoIncrement: false,
  });
  expect(optional.parse(null)).toBeNull();
  expect(() => original.parse(null)).toThrow();
  expect(column.bigint().parse("9007199254740993")).toBe("9007199254740993");
  expect(column.bigint().parse(1n)).toBe("1");
  expect(() => column.bigint().parse(Number.MAX_SAFE_INTEGER + 1)).toThrow();
  expect(() => column.bigint().parse("9223372036854775808")).toThrow();
  expect(
    column.decimal(38, 18).parse("9007199254740993.123456789012345678"),
  ).toBe("9007199254740993.123456789012345678");
  expect(() => column.decimal(38, 18).parse(0.1)).toThrow();
  expect(() => column.decimal(2, 1).parse("10.0")).toThrow();
  expect(column.boolean().parse(0)).toBe(false);
  expect(() => column.boolean().parse("false")).toThrow();
});

test("tables snapshot input and reject invalid constraints", () => {
  const columns = {
    id: column.integer().autoIncrement(),
    label: column.text(),
  };
  const keys: ["id"] = ["id"];
  const indexes = { label_idx: { columns: ["label"] as ["label"] } };
  const definition = table("items", columns, { primaryKey: keys, indexes });
  columns.label = column.text().nullable() as typeof columns.label;
  indexes.label_idx.columns[0] = "id" as "label";
  expect(definition.columns.label.definition.nullable).toBe(false);
  expect(definition.indexes.label_idx.columns).toEqual(["label"]);
  expect(() => table("items; DROP TABLE users", columns)).toThrow();
  expect(() =>
    table("items", { id: column.integer().nullable() }, { primaryKey: ["id"] }),
  ).toThrow("nullable");
  expect(() =>
    table("items", { id: column.integer().default(1).autoIncrement() }),
  ).toThrow("without a default");
  expect(() =>
    table(
      "items",
      { id: column.integer() },
      { primaryKey: ["missing"] as never },
    ),
  ).toThrow();
  expect(() => column.varchar(0)).toThrow();
  expect(() => column.decimal(5, 6)).toThrow();
  expect(() => column.text().autoIncrement()).toThrow();
});

test.each([
  ["tinyint", -128, 127],
  ["smallint", -32768, 32767],
] as const)(
  "%s validates signed bounds, defaults and nullable values",
  (kind, min, max) => {
    const value = column[kind]();
    expect(value.parse(min)).toBe(min);
    expect(value.parse(max)).toBe(max);
    expect(value.parse(0)).toBe(0);
    for (const invalid of [
      min - 1,
      max + 1,
      0.5,
      NaN,
      Infinity,
      "1",
      true,
      null,
    ])
      expect(() => value.parse(invalid)).toThrow(kind);
    expect(value.nullable().parse(null)).toBeNull();
    expect(value.default(max).definition.default).toBe(max);
    expect(() => value.default(max + 1)).toThrow(kind);
    expect(
      table("counters", { id: value.autoIncrement() }, { primaryKey: ["id"] })
        .columns.id.definition.autoIncrement,
    ).toBe(true);
  },
);

test("foreign key definitions are validated and copied immutably", () => {
  const columns = {
    id: column.integer(),
    parentId: column.integer().nullable(),
  };
  const fk = {
    columns: ["parentId"] as "parentId"[],
    references: { table: "parents", columns: ["id"] },
  };
  const source = table("children", columns, {
    foreignKeys: { child_parent: fk },
  });
  fk.columns.length = 0;
  fk.references.columns[0] = "changed";
  expect(source.foreignKeys.child_parent).toEqual({
    columns: ["parentId"],
    references: { table: "parents", columns: ["id"] },
    onDelete: "NO ACTION",
    onUpdate: "NO ACTION",
  });
  expect(Object.isFrozen(source.foreignKeys.child_parent.references)).toBe(
    true,
  );
  const valid = source.foreignKeys.child_parent;
  const invalid = (value: unknown) => () =>
    table("children", columns, {
      foreignKeys: { child_parent: value as typeof valid },
    });
  for (const values of [[], ["missing"], ["parentId", "parentId"]])
    expect(invalid({ ...valid, columns: values })).toThrow();
  for (const references of [
    { table: "bad;name", columns: ["id"] },
    { table: "parents", columns: [] },
    { table: "parents", columns: ["id", "id"] },
  ])
    expect(invalid({ ...valid, references })).toThrow();
  expect(invalid({ ...valid, onDelete: "SET DEFAULT" })).toThrow("action");
  expect(invalid({ ...valid, columns: ["id"], onDelete: "SET NULL" })).toThrow(
    "nullable",
  );
  expect(invalid({ ...valid, columns: ["id"], onUpdate: "SET NULL" })).toThrow(
    "nullable",
  );
  expect(() =>
    table("children", columns, {
      foreignKeys: {
        child_parent: { ...valid, onDelete: "SET NULL", onUpdate: "RESTRICT" },
      },
    }),
  ).not.toThrow();
});

// Compile-time guard: local columns use the actual table's column names.
function foreignKeyTypes() {
  table(
    "children",
    { id: column.integer() },
    {
      foreignKeys: {
        child_parent: {
          // @ts-expect-error unknown local column
          columns: ["missing"],
          references: { table: "parents", columns: ["id"] },
        },
      },
    },
  );
  table(
    "children",
    { id: column.integer() },
    {
      foreignKeys: {
        child_parent: {
          columns: ["id"],
          references: { table: "parents", columns: ["id"] },
          // @ts-expect-error unsupported action
          onDelete: "SET DEFAULT",
        },
      },
    },
  );
}
void foreignKeyTypes;

test("BIGINT accepts both signed boundaries without losing digits and normalizes leading zeros", () => {
  const value = column.bigint();
  for (const integer of [-9223372036854775808n, 9223372036854775807n]) {
    expect(value.parse(integer)).toBe(integer.toString());
    expect(value.parse(integer.toString())).toBe(integer.toString());
  }
  expect(value.parse("00042")).toBe("42");
  expect(value.parse("-000")).toBe("0");
  for (const invalid of [
    "-9223372036854775809",
    "9223372036854775808",
    "1.0",
    "1e3",
    " 1",
    "",
    NaN,
    Infinity,
    1.5,
  ])
    expect(() => value.parse(invalid)).toThrow("bigint");
});

test("DECIMAL validates integer and fractional digits independently without rounding", () => {
  const value = column.decimal(5, 2);
  for (const exact of ["999.99", "-999.99", "000999.99", "0.00", "-0.00"])
    expect(value.parse(exact)).toBe(exact);
  for (const invalid of [
    "1000",
    "-1000.00",
    "0.001",
    "1e2",
    ".5",
    "1.",
    "",
    1,
    1n,
    NaN,
  ])
    expect(() => value.parse(invalid)).toThrow("decimal");
  expect(column.decimal(2, 2).parse("0.99")).toBe("0.99");
  expect(() => column.decimal(2, 2).parse("1")).toThrow("decimal");
  expect(column.decimal(3, 0).parse("999")).toBe("999");
  expect(() => column.decimal(3, 0).parse("1.0")).toThrow("decimal");
  expect(value.nullable().default(null).parse(null)).toBeNull();
  expect(value.default("999.99").definition.default).toBe("999.99");
  expect(() => value.default("1000.00")).toThrow("decimal");
});

test.each([
  [0, 0],
  [66, 0],
  [1.5, 0],
  [NaN, 0],
  [Infinity, 0],
  [5, -1],
  [5, 1.5],
  [5, NaN],
  [5, Infinity],
  [65, 31],
])(
  "invalid DECIMAL(%s,%s) definitions are rejected before use",
  (precision, scale) => {
    expect(() => column.decimal(precision, scale)).toThrow("Invalid decimal");
  },
);

test("VARCHAR counts Unicode code points and nullable defaults do not alter the source", () => {
  const value = column.varchar(2);
  expect(value.parse("😀猫")).toBe("😀猫");
  expect(() => value.parse("😀猫a")).toThrow("varchar");
  expect(() => value.parse(12)).toThrow("string");
  expect(value.nullable().default(null).definition.default).toBeNull();
  expect(value.definition).not.toHaveProperty("default");
  expect(value.definition.nullable).toBe(false);
  expect(() => value.default("abc")).toThrow("varchar");
});

test("timestamp accepts valid Date values without mutation and rejects invalid dates", () => {
  const date = new Date("2026-01-02T03:04:05.123Z");
  expect(column.timestamp().parse(date)).toBe("2026-01-02T03:04:05.123Z");
  expect(date.toISOString()).toBe("2026-01-02T03:04:05.123Z");
  for (const invalid of [new Date(NaN), 0, null, "2026-01-02", "not a date"])
    expect(() => column.timestamp().parse(invalid)).toThrow("timestamp");
});

test("native column decoders preserve enum labels, JSON strings and timestamp precision", () => {
  const state = column.enum("order_state", ["New", "Done"]);
  const typed: "New" | "Done" = state.parse("New");
  expect(typed).toBe("New");
  expect(() => state.parse("new")).toThrow();
  expect(() => column.enum("flags", ["x", "x"])).toThrow();
  expect(() => column.enum("flags", [])).toThrow();
  expect(() => column.array(column.text().nullable())).toThrow();
  expect(() => column.array(column.array(column.text()))).toThrow();
  expect(column.array(column.text()).nullable().parse(null)).toBeNull();
  expect(column.array(state).parse('{New,"Done"}')).toEqual(["New", "Done"]);
  expect(() => column.array(state).parse(["other"])).toThrow();
  const json = column.jsonb();
  expect(json.encode("hello")).toBe('"hello"');
  expect(json.encode(null)).toBe("null");
  expect(json.nullable().encode(null)).toBeNull();
  expect(() => json.parse({ key: undefined })).toThrow();
  expect(() => json.default("hello")).toThrow();
  expect(column.timestamptz().parse("2020-03-01 12:30:45.123456+00")).toBe(
    "2020-03-01 12:30:45.123456+00",
  );
  expect(() => column.timestamptz().parse("2020-03-01 12:30:45")).toThrow();
});

test("MySQL unsigned integers enforce the physical range without losing precision", () => {
  for (const [kind, max] of [
    ["tinyint", 255],
    ["smallint", 65535],
    ["mediumint", 16777215],
    ["integer", 4294967295],
  ] as const) {
    const col = column[kind]({ unsigned: true });
    expect(col.parse(0)).toBe(0);
    expect(col.default(max).definition.default).toBe(max);
    expect(() => col.parse(-1)).toThrow();
    expect(() => col.parse(max + 1)).toThrow();
  }
  const big = column.bigint({ unsigned: true });
  expect(big.parse(18446744073709551615n)).toBe("18446744073709551615");
  expect(() => big.parse(-1n)).toThrow();
  expect(() => big.parse(18446744073709551616n)).toThrow();
});
