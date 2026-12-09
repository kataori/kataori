import { identityKey } from "./resultResolver.js";

test("identity keys distinguish SQL types, tuple boundaries, and partial nulls", () => {
  const vectors = [
    [1],
    ["1"],
    [1n],
    ["n1;"],
    ["s1:a"],
    ["", "ab"],
    ["a", "b"],
    ["ab", ""],
    ["a:|", "b"],
    ["a", ":|b"],
    [null, 1],
    ["null", 1],
    [0, 1],
    [true, 1],
    [Buffer.from("a"), 1],
    ["61", 1],
    [new Date(0), 1],
    [new Date(0).toISOString(), 1],
    ["[", "]"],
    ["😀", "é"],
    ["😀é", ""],
  ];
  const keys = vectors.map((values) => identityKey(values, "Record"));
  expect(new Set(keys).size).toBe(vectors.length);
  expect(identityKey([Buffer.from("a"), 1], "Record")).toBe(
    identityKey([Buffer.from([97]), 1], "Record"),
  );
  expect(identityKey([null, null], "Record")).toBeNull();
  expect(() => identityKey([null, undefined], "Record")).toThrow(
    "Missing identity column for Record",
  );
});
