import { column, table } from "@kataori/db/schema";
import {
  createSnapshot,
  generateMigration,
  generateSchemaDoc,
  parseSnapshot,
  serializeSnapshot,
} from "./index.js";

const cols = { low: column.integer(), high: column.integer() };
const limits = (checks?: Record<string, string>) =>
  table("limits", cols, { checks });
test.each(["mysql", "postgres"] as const)(
  "%s preserves checks in snapshots and documentation",
  (dialect) => {
    const tables = [limits({ range_ok: "low <= high", low_ok: "low >= 0" })];
    const snapshot = createSnapshot(tables, dialect);
    expect(Object.keys(snapshot.tables[0].checks!)).toEqual([
      "low_ok",
      "range_ok",
    ]);
    expect(parseSnapshot(serializeSnapshot(snapshot))).toEqual(snapshot);
    expect(
      generateMigration({
        dialect,
        previous: snapshot,
        tables: [limits({ low_ok: "low >= 0", range_ok: "low <= high" })],
      }).statements,
    ).toEqual([]);
    expect(generateSchemaDoc({ dialect, tables })).toContain("low &#60;= high");
    expect(
      serializeSnapshot(createSnapshot([limits()], dialect)),
    ).not.toContain('"checks"');
    expect(
      generateMigration({
        dialect,
        tables,
        previous: createSnapshot([limits()], dialect),
      }).warnings,
    ).toHaveLength(2);
  },
);

test("validates names, expressions and collisions when reading snapshots", () => {
  const snapshot = createSnapshot([limits()], "mysql");
  for (const checks of [
    [],
    null,
    { "bad name": "low > 0" },
    { ok: 1 },
    { ok: " " },
    { ok: "low > 0)" },
    { ok: "(low > 0" },
    { ok: "low > 0; high > 0" },
    { ok: "low > 0 /*comment*/" },
  ])
    expect(() =>
      parseSnapshot({
        ...snapshot,
        tables: [{ ...snapshot.tables[0], checks }],
      }),
    ).toThrow();
  const tables = [
    limits({ rule: "low > 0" }),
    table("others", cols, { checks: { rule: "low > 1" } }),
  ];
  expect(() => createSnapshot(tables, "mysql")).toThrow(/Conflicting CHECK/);
  expect(createSnapshot(tables, "postgres").tables).toHaveLength(2);
});

test("releases schema-wide MySQL check names before moving them to another table", () => {
  const before = [limits({ lower: "low > 0" })];
  const after = [
    table("another", cols, { checks: { lower: "low > 1" } }),
    limits(),
  ];
  const { statements } = generateMigration({
    dialect: "mysql",
    tables: after,
    previous: createSnapshot(before, "mysql"),
  });
  expect(statements[0]).toBe("ALTER TABLE `limits` DROP CHECK `lower`");
  expect(statements).toHaveLength(2);
});
