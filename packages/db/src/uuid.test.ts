import { vi } from "vitest";
import { column } from "./schema.js";
import { parseUuid, uuid } from "./uuid.js";

test("v4/v7 have RFC versions and variants, v7 embeds 48-bit Unix milliseconds", () => {
  vi.spyOn(Date, "now").mockReturnValue(1645557742000);
  expect(uuid.v4()).toMatch(
    /^[0-9a-f-]{14}4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  const values = Array.from({ length: 256 }, () => uuid.v7());
  expect(new Set(values).size).toBe(values.length);
  for (const value of values) {
    expect(value).toMatch(
      /^017f22e2-79b0-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(parseUuid(value)).toBe(value);
  }
  for (const invalid of [-1, NaN, 0x1000000000000]) {
    vi.spyOn(Date, "now").mockReturnValue(invalid);
    expect(uuid.v7).toThrow("48 bits");
  }
});

test("UUID columns normalize text, keep generation outside physical definitions and allow explicit IDs", () => {
  const value = uuid.v4();
  expect(column.uuid().parse(value.toUpperCase())).toBe(value);
  const bytes = Buffer.from(value.replaceAll("-", ""), "hex");
  expect(column.uuid().encode(value, "mysql")).toEqual(bytes);
  expect(column.uuid().encode(value, "postgres")).toBe(value);
  expect(column.uuid().parse(bytes)).toBe(value);
  expect(() => column.uuid().parse(Buffer.alloc(15))).toThrow("UUID");
  for (const invalid of [
    null,
    1,
    "bad",
    value.slice(0, 14) + "0" + value.slice(15),
    "00000000-0000-0000-0000-000000000000",
  ])
    expect(() => parseUuid(invalid)).toThrow();
  expect(column.uuidv4().generate()[14]).toBe("4");
  expect(column.uuidv7().generate()[14]).toBe("7");
  expect(column.uuidv7().nullable().generate()).toMatch(/-7/);
  expect(column.uuidv7().nullable().parse(null)).toBeNull();
  expect(column.uuidv7().definition).toEqual(column.uuid().definition);
  expect(() => column.uuid().generate()).toThrow("generator");
  expect(column.uuidv7().default(value).createDefault).toBeUndefined();
});
