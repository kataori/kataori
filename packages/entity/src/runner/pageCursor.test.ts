import { cursorOrder, pageCursor } from "./pageCursor.js";

test("cursor preserves exact driver values including bytes, bigint, dates and numeric text", () => {
  const keys = [
    Buffer.from([0, 255]),
    0n,
    9007199254740993n,
    new Date("2026-01-01T00:00:01.123Z"),
    "1.0000000000000000001",
    false,
    7.5,
  ];
  const columns = keys.map((_, index) => String(index));
  const cursor = pageCursor("Entry", columns, "ASC");
  const token = cursor.encode(keys);
  expect(cursor.decode(token)).toEqual(keys);
  expect(() =>
    pageCursor("Entry", [...columns].reverse(), "ASC").decode(token),
  ).toThrow(TypeError);
  const [header] = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  const alter = (values: unknown[]) =>
    Buffer.from(JSON.stringify([header, values])).toString("base64url");
  for (const value of [
    null,
    {},
    ["bytes", "?"],
    ["bigint", "1.1"],
    ["date", "invalid"],
    ["unknown", "1"],
  ]) {
    expect(() =>
      cursor.decode(alter([value, ...keys.slice(1).map(() => 1)])),
    ).toThrow(TypeError);
  }
  expect(() => cursor.decode(alter([]))).toThrow(TypeError);
});

test("cursors reject a change of NULL placement and retain the default format", () => {
  const token = pageCursor("Entry", ["tag"], ["ASC"], ["last"]).encode([null]);
  for (const placement of [undefined, ["first"] as const]) {
    expect(() =>
      pageCursor("Entry", ["tag"], ["ASC"], placement).decode(token),
    ).toThrow(TypeError);
  }
  expect(
    pageCursor("Entry", ["tag"], ["ASC"], [undefined]).encode([null]),
  ).toBe(pageCursor("Entry", ["tag"], ["ASC"]).encode([null]));
});

test("cursor order completes missing composite keys without repeating explicit ones", () => {
  expect(
    cursorOrder(
      [{ column: "date" }, { column: "seq", direction: "ASC" }],
      ["tenant", "seq"],
      "DESC",
    ),
  ).toEqual([
    { column: "date", direction: "DESC" },
    { column: "seq", direction: "ASC" },
    { column: "tenant", direction: "ASC" },
  ]);
  for (const order of [
    [],
    [{ column: "t0.created" }],
    [{ field: "count" }, { field: "count" }],
    [{ field: "count", column: "count" }],
    [{ column: "" }],
    [{ column: "x" }, { column: "x" }],
    [{ column: "x", nulls: "middle" }],
    [{ column: "x", direction: "sideways" }],
  ]) {
    expect(() => cursorOrder(order as never, ["id"], "ASC")).toThrow(TypeError);
  }
});

test("aggregate cursors canonicalize safe integers across query plans without rounding large keys", () => {
  const cursor = pageCursor(
    "Order",
    [["field", "maximum"], "id"],
    ["DESC", "DESC"],
  );
  expect(cursor.encode([21890n, 23])).toBe(cursor.encode([21890, 23]));
  expect(cursor.decode(cursor.encode([9007199254740993n, 23]))).toEqual([
    9007199254740993n,
    23,
  ]);
});
