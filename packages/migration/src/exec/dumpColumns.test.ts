import { dumpColumn } from "./dumpColumns.js";

test("imports MySQL UUID literal defaults without inferring an application generator", () => {
  const value = dumpColumn(
    {
      typ: "binary(16)",
      extra: "DEFAULT_GENERATED",
      def: "unhex('0123456789ab4def8123456789abcdef')",
    },
    true,
  );
  expect(value.definition).toMatchObject({
    kind: "uuid",
    default: "01234567-89ab-4def-8123-456789abcdef",
  });
  expect(value.createDefault).toBeUndefined();
});

test("preserves nullability, signed decimal defaults and PostgreSQL literal quotes", () => {
  expect(
    dumpColumn(
      { typ: "bigint", def: "'-9223372036854775808'::bigint", nullable: "YES" },
      false,
    ).definition,
  ).toMatchObject({
    kind: "bigint",
    nullable: true,
    default: "-9223372036854775808",
  });
  expect(
    dumpColumn({ typ: "text", def: "'O''Brien'::text" }, false).definition
      .default,
  ).toBe("O'Brien");
});

test("rejects physical types or attributes that cannot be recreated", () => {
  for (const typ of ["int unsigned zerofill", "datetime", "date", "json"])
    expect(() => dumpColumn({ typ }, true)).toThrow(/Unsupported column type/);
  expect(() =>
    dumpColumn({ typ: "integer", def: "nextval('seq'::regclass)" }, false),
  ).toThrow(/default expression/);
  expect(() =>
    dumpColumn({ typ: "varchar(50)", extra: "STORED GENERATED" }, true),
  ).toThrow(/column attributes/);
  expect(() => dumpColumn({ typ: "integer[]", dimensions: 2 }, false)).toThrow(
    /dimensions/,
  );
});
