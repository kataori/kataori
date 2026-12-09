import { column, table } from "@kataori/db/schema";
import {
  createSnapshot,
  parseSnapshot,
  serializeSnapshot,
} from "./snapshot.js";

const users = () => table("users", { name: column.varchar(50) });

test("untrusted snapshots are rejected", () => {
  const previous = createSnapshot([users()], "postgres");
  for (const value of [
    null,
    {},
    { ...previous, version: 2 },
    { ...previous, dialect: "sqlite" },
    { ...previous, extra: true },
  ])
    expect(() => parseSnapshot(value)).toThrow();
  const corrupt = JSON.parse(serializeSnapshot(previous));
  corrupt.tables[0].columns.name.length = "10); DROP TABLE users;--";
  expect(() => parseSnapshot(corrupt)).toThrow();
});

test("duplicate tables are rejected", () => {
  expect(() => createSnapshot([users(), users()], "postgres")).toThrow(
    "Duplicate table",
  );
});

test("snapshot defaults are normalized through column decoders", () => {
  const value = JSON.parse(
    serializeSnapshot(
      createSnapshot(
        [table("flags", { active: column.boolean().default(true) })],
        "postgres",
      ),
    ),
  );
  value.tables[0].columns.active.default = 1;
  expect(parseSnapshot(value).tables[0].columns.active.default).toBe(true);
});
