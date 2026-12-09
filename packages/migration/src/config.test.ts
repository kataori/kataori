import { column, table } from "@kataori/db/schema";
import { defineMigrationConfig, validateConfig } from "./config.js";

test("typed config retains shared table definitions and optional output directory", () => {
  const users = table("users", { id: column.uuidv7() }, { primaryKey: ["id"] });
  const config = defineMigrationConfig({
    dialect: "postgres",
    tables: [users],
  });
  expect(validateConfig(config)).toBe(config);
  expect(config.tables[0]).toBe(users);
});

test.each([
  { dialect: "mysql", tables: [], seeds: {} },
  { dialect: "mysql", tables: [], seeds: [{ name: "demo" }] },
  { dialect: "mysql", tables: [], seeds: [{ name: "--list", run() {} }] },
  {
    dialect: "mysql",
    tables: [],
    seeds: Array(2).fill({ name: "demo", run() {} }),
  },
  { dialect: "mysql", tables: [], connect: {} },
  null,
  [],
  {},
  { dialect: "sqlite", tables: [] },
  { dialect: "mysql", tables: {} },
  { dialect: "mysql", tables: [], outDir: " " },
  { dialect: "mysql", tables: [], outDir: 3 },
  { dialect: "mysql", tables: [], output: "wrong" },
])("rejects invalid config: %p", (value) => {
  expect(() => validateConfig(value)).toThrow();
});

test("the legacy ledger must be separate from managed tables and the new ledger", () => {
  const config = {
    dialect: "mysql",
    tables: [table("users", { id: column.integer() })],
  };
  for (const legacyHistoryTable of ["", "_kataori_migrations", "users", 42]) {
    expect(() => validateConfig({ ...config, legacyHistoryTable })).toThrow(
      "legacyHistoryTable",
    );
  }
  expect(
    validateConfig({ ...config, legacyHistoryTable: "__migrate__" })
      .legacyHistoryTable,
  ).toBe("__migrate__");
});
