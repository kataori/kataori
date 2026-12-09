import { column, table } from "@kataori/db/schema";
import { generateMigration } from "./generateMigration.js";
import {
  createSnapshot,
  parseSnapshot,
  serializeSnapshot,
} from "./snapshot.js";

test("shared enum lifecycle follows its scalar and array references", () => {
  const state = column.enum("State", ["a", "it's done"]);
  const a = table("a", { value: state.default("a") });
  const b = table("b", { value: column.array(state) });
  const first = generateMigration({ dialect: "postgres", tables: [a, b] });
  expect(first.statements[0]).toBe(
    `CREATE TYPE "State" AS ENUM ('a', 'it''s done')`,
  );
  expect(first.statements).toHaveLength(3);
  const previous = parseSnapshot(serializeSnapshot(first.snapshot));
  expect(
    generateMigration({ dialect: "postgres", previous, tables: [a, b] }).sql,
  ).toBe("");
  expect(
    generateMigration({ dialect: "postgres", previous, tables: [b] })
      .statements,
  ).toEqual(['DROP TABLE "a"']);
  expect(
    generateMigration({
      dialect: "postgres",
      previous,
      tables: [],
    }).statements.at(-1),
  ).toBe('DROP TYPE "State"');
  const change = (labels: string[], def = "a") =>
    generateMigration({
      dialect: "postgres",
      previous,
      tables: [
        table("a", { value: column.enum("State", labels).default(def) }),
      ],
    });
  expect(
    change(["a", "b", "c", "it's done", "z"]).statements.slice(0, 3),
  ).toEqual([
    `ALTER TYPE "State" ADD VALUE 'b' BEFORE 'it''s done'`,
    `ALTER TYPE "State" ADD VALUE 'c' BEFORE 'it''s done'`,
    `ALTER TYPE "State" ADD VALUE 'z'`,
  ]);
  expect(() => change(["a"])).toThrow(/custom SQL/);
  expect(() => change(["it's done", "a"])).toThrow(/custom SQL/);
  expect(() => change(["a", "it's done", "b"], "b")).toThrow(
    /separate migrations/,
  );
  expect(() =>
    createSnapshot(
      [a, table("c", { value: column.enum("State", ["x"]) })],
      "postgres",
    ),
  ).toThrow(/Conflicting labels/);
});

test("MySQL enums are local to each column and PostgreSQL-only kinds are rejected", () => {
  const make = (name: string, values: string[]) =>
    table("a", { status: column.enum(name, values) });
  const previous = createSnapshot([make("state", ["a"])], "mysql");
  expect(
    generateMigration({
      dialect: "mysql",
      previous,
      tables: [make("renamed", ["a"])],
    }).sql,
  ).toBe("");
  const append = generateMigration({
    dialect: "mysql",
    previous,
    tables: [make("state", ["a", "b"])],
  });
  expect(append.statements).toEqual([
    "ALTER TABLE `a` MODIFY COLUMN `status` ENUM('a','b') NOT NULL",
  ]);
  expect(append.destructive).toBe(false);
  for (const value of [
    column.array(column.text()),
    column.jsonb(),
    column.timestamptz(),
  ])
    expect(() => createSnapshot([table("a", { value })], "mysql")).toThrow(
      /requires PostgreSQL/,
    );
  expect(() =>
    createSnapshot(
      [table("a", { value: column.array(column.tinyint()) })],
      "postgres",
    ),
  ).toThrow(/TINYINT/);
});
