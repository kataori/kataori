import { column, type ForeignKeyDefinition, table } from "@kataori/db/schema";
import {
  createSnapshot,
  generateMigration,
  parseSnapshot,
  serializeSnapshot,
} from "./index.js";

const reference = {
  columns: ["parentId"],
  references: { table: "parents", columns: ["id"] },
} as const;
const parent = () =>
  table("parents", { id: column.integer() }, { primaryKey: ["id"] });
const child = (fk: ForeignKeyDefinition<"parentId"> = reference) =>
  table(
    "children",
    {
      id: column.integer(),
      parentId: column.integer().nullable(),
    },
    { primaryKey: ["id"], foreignKeys: { children_parent: fk } },
  );

test("MySQL rejects conflicting explicit text settings on foreign keys", () => {
  const parent = table(
    "parents",
    { id: column.varchar(20).collation("ascii_bin") },
    { primaryKey: ["id"] },
  );
  const child = table(
    "children",
    { parentId: column.varchar(20).collation("ascii_general_ci") },
    { foreignKeys: { children_parent: reference } },
  );
  expect(() => createSnapshot([parent, child], "mysql")).toThrow(
    "Foreign key column collation must match: children_parent",
  );
});

describe.each(["mysql", "postgres"] as const)("%s foreign keys", (dialect) => {
  const q = (name: string) =>
    dialect === "mysql" ? `\`${name}\`` : `"${name}"`;
  test("creates constraints after all tables and round-trips without differences", () => {
    const tables = [
      child({ ...reference, onDelete: "SET NULL", onUpdate: "CASCADE" }),
      parent(),
    ];
    const plan = generateMigration({ dialect, tables });
    expect(plan.statements.at(-1)).toBe(
      `ALTER TABLE ${q("children")} ADD CONSTRAINT ${q("children_parent")} FOREIGN KEY (${q("parentId")}) REFERENCES ${q("parents")} (${q("id")}) ON DELETE SET NULL ON UPDATE CASCADE`,
    );
    expect(
      plan.statements.filter((s) => s.startsWith("CREATE TABLE")),
    ).toHaveLength(2);
    const previous = parseSnapshot(serializeSnapshot(plan.snapshot));
    expect(generateMigration({ dialect, tables, previous }).sql).toBe("");
    expect(
      serializeSnapshot(createSnapshot([...tables].reverse(), dialect)),
    ).toBe(serializeSnapshot(previous));
    expect(plan.warnings).toEqual([]);
    expect(
      Object.isFrozen(
        previous.tables[0].foreignKeys.children_parent.references.columns,
      ),
    ).toBe(true);
  });
  test("supports composite unique references, self references and cycles", () => {
    const a = table(
      "a",
      {
        id: column.integer(),
        tenant: column.integer(),
        parent: column.integer().nullable(),
      },
      {
        primaryKey: ["id"],
        indexes: { a_key: { columns: ["tenant", "id"], unique: true } },
        foreignKeys: {
          a_self: {
            columns: ["tenant", "parent"],
            references: { table: "a", columns: ["tenant", "id"] },
          },
          a_b: {
            columns: ["parent"],
            references: { table: "b", columns: ["id"] },
          },
        },
      },
    );
    const b = table(
      "b",
      { id: column.integer() },
      {
        primaryKey: ["id"],
        foreignKeys: {
          b_a: { columns: ["id"], references: { table: "a", columns: ["id"] } },
        },
      },
    );
    const plan = generateMigration({ dialect, tables: [a, b] });
    expect(
      plan.statements.slice(-3).every((s) => s.includes("ADD CONSTRAINT")),
    ).toBe(true);
    const drop = generateMigration({
      dialect,
      tables: [],
      previous: plan.snapshot,
    });
    expect(
      drop.statements
        .slice(0, 3)
        .every((s) =>
          s.includes(
            dialect === "mysql" ? "DROP FOREIGN KEY" : "DROP CONSTRAINT",
          ),
        ),
    ).toBe(true);
    expect(
      drop.statements.slice(3).every((s) => s.startsWith("DROP TABLE")),
    ).toBe(true);
  });
  test("adds, changes and removes constraints on existing tables", () => {
    const plain = table("children", child().columns, { primaryKey: ["id"] });
    const old = createSnapshot([plain, parent()], dialect);
    const added = generateMigration({
      dialect,
      previous: old,
      tables: [child(), parent()],
    });
    expect(added.sql).toContain("ADD CONSTRAINT");
    expect(added.warnings.join(" ")).toContain("existing rows");
    const changed = generateMigration({
      dialect,
      previous: added.snapshot,
      tables: [child({ ...reference, onDelete: "CASCADE" }), parent()],
    });
    expect(changed.statements).toHaveLength(2);
    expect(changed.statements[0]).toContain("DROP");
    expect(changed.statements[1]).toContain("ON DELETE CASCADE");
    const removed = generateMigration({
      dialect,
      previous: changed.snapshot,
      tables: [plain, parent()],
    });
    expect(removed.statements[0]).toContain("DROP");
    expect(removed.sql).not.toContain("ADD CONSTRAINT");
    expect(removed.destructive).toBe(false);
  });
  test("releases constraints before changing endpoint types or dropping columns", () => {
    const previous = createSnapshot([child(), parent()], dialect);
    const tables = [
      table(
        "children",
        { id: column.integer(), parentId: column.bigint().nullable() },
        { primaryKey: ["id"], foreignKeys: { children_parent: reference } },
      ),
      table("parents", { id: column.bigint() }, { primaryKey: ["id"] }),
    ];
    const altered = generateMigration({ dialect, previous, tables });
    expect(altered.statements[0]).toContain("DROP");
    expect(altered.statements.at(-1)).toContain("ADD CONSTRAINT");
    const dropped = generateMigration({
      dialect,
      previous,
      tables: [
        table("children", { id: column.integer() }, { primaryKey: ["id"] }),
      ],
    });
    expect(dropped.statements[0]).toContain("DROP");
    expect(dropped.statements[1]).toBe(`DROP TABLE ${q("parents")}`);
    expect(dropped.statements.at(-1)).toContain("DROP COLUMN");
  });
  test("rebuilds a referencing constraint around a replaced unique index", () => {
    const make = (name: string) =>
      table(
        "parents",
        { id: column.integer() },
        { indexes: { [name]: { columns: ["id"], unique: true } } },
      );
    const previous = createSnapshot([child(), make("old_unique")], dialect);
    const changed = generateMigration({
      dialect,
      previous,
      tables: [child(), make("new_unique")],
    });
    expect(changed.statements[0]).toContain("DROP");
    expect(changed.statements[1]).toContain("DROP INDEX");
    expect(changed.statements.at(-1)).toContain("ADD CONSTRAINT");
  });
  test("does not rebuild constraints for unrelated columns", () => {
    const previous = createSnapshot([child(), parent()], dialect);
    const changed = generateMigration({
      dialect,
      previous,
      tables: [
        child(),
        table(
          "parents",
          { ...parent().columns, extra: column.text().nullable() },
          { primaryKey: ["id"] },
        ),
      ],
    });
    expect(changed.statements).toHaveLength(1);
    expect(changed.statements[0]).toContain("ADD COLUMN");
  });
  test("rejects missing targets, non-unique targets and incompatible types", () => {
    expect(() => createSnapshot([child()], dialect)).toThrow(
      "Unknown referenced table",
    );
    expect(() =>
      createSnapshot(
        [
          parent(),
          child({
            ...reference,
            references: { table: "parents", columns: ["missing"] },
          }),
        ],
        dialect,
      ),
    ).toThrow("Unknown referenced column");
    expect(() =>
      createSnapshot([child(), table("parents", parent().columns)], dialect),
    ).toThrow("primary key or unique");
    expect(() =>
      createSnapshot(
        [
          child(),
          table("parents", { id: column.bigint() }, { primaryKey: ["id"] }),
        ],
        dialect,
      ),
    ).toThrow("types must match");
    expect(() =>
      generateMigration({
        dialect,
        previous: createSnapshot([parent(), child()], dialect),
        tables: [child()],
      }),
    ).toThrow("Unknown referenced table");
  });
  test("rejects corrupted persisted constraints and reads old snapshots", () => {
    const snapshot = JSON.parse(
      serializeSnapshot(createSnapshot([child(), parent()], dialect)),
    );
    snapshot.tables[0].foreignKeys.children_parent.unexpected = true;
    expect(() => parseSnapshot(snapshot)).toThrow(
      "Unknown schema snapshot property",
    );
    delete snapshot.tables[0].foreignKeys.children_parent.unexpected;
    snapshot.tables[0].foreignKeys.children_parent.onDelete =
      "CASCADE; DROP TABLE parents";
    expect(() => parseSnapshot(snapshot)).toThrow("Invalid foreign key action");
    snapshot.tables[0].foreignKeys.children_parent.onDelete = null;
    expect(() => parseSnapshot(snapshot)).toThrow("Invalid foreign key action");
    for (const item of snapshot.tables) delete item.foreignKeys;
    expect(
      parseSnapshot(snapshot).tables.every(
        (t) => Object.keys(t.foreignKeys).length === 0,
      ),
    ).toBe(true);
  });
});

test("MySQL tracks required supporting indexes and reuses explicit left prefixes", () => {
  const snapshot = createSnapshot([child(), parent()], "mysql");
  expect(snapshot.tables[0].indexes.children_parent).toEqual({
    columns: ["parentId"],
    unique: false,
  });
  const custom = table("children", child().columns, {
    primaryKey: ["id"],
    foreignKeys: child().foreignKeys,
    indexes: { lookup: { columns: ["parentId", "id"] } },
  });
  const next = generateMigration({
    dialect: "mysql",
    previous: snapshot,
    tables: [custom, parent()],
  });
  expect(next.snapshot.tables[0].indexes).toEqual({
    lookup: { columns: ["parentId", "id"], unique: false },
  });
  expect(next.statements[0]).toContain("DROP FOREIGN KEY");
  expect(next.statements[1]).toContain("DROP INDEX");
  expect(next.statements.at(-1)).toContain("ADD CONSTRAINT");
  expect(() =>
    createSnapshot(
      [
        parent(),
        table("children", child().columns, {
          foreignKeys: child().foreignKeys,
          indexes: { children_parent: { columns: ["id"] } },
        }),
      ],
      "mysql",
    ),
  ).toThrow("supporting index name conflicts");
});

test("constraint names are database-wide on MySQL and table-local on PostgreSQL", () => {
  const a = table(
    "a",
    { id: column.integer() },
    {
      primaryKey: ["id"],
      foreignKeys: {
        shared: {
          columns: ["id"],
          references: { table: "parents", columns: ["id"] },
        },
      },
    },
  );
  const b = table("b", a.columns, {
    primaryKey: ["id"],
    foreignKeys: a.foreignKeys,
  });
  expect(() => createSnapshot([a, b, parent()], "mysql")).toThrow(
    "Conflicting foreign key name",
  );
  expect(() => createSnapshot([a, b, parent()], "postgres")).not.toThrow();
  const conflict = table("a", a.columns, {
    primaryKey: ["id"],
    foreignKeys: { a_pkey: a.foreignKeys.shared },
  });
  expect(() => createSnapshot([conflict, parent()], "postgres")).toThrow(
    "Conflicting foreign key name",
  );
});

test("MySQL supporting indexes are deterministic and allow prototype-like identifiers", () => {
  const foreignKeys = {
    z_fk: { ...reference, columns: ["parentId"] as const },
    a_fk: { ...reference, columns: ["parentId"] as const },
  };
  const make = (
    foreignKeys: Record<string, ForeignKeyDefinition<"parentId">>,
  ) => table("children", child().columns, { foreignKeys });
  const first = createSnapshot([make(foreignKeys), parent()], "mysql");
  const reordered = createSnapshot(
    [make({ a_fk: foreignKeys.a_fk, z_fk: foreignKeys.z_fk }), parent()],
    "mysql",
  );
  expect(serializeSnapshot(first)).toBe(serializeSnapshot(reordered));
  expect(Object.keys(first.tables[0].indexes)).toEqual(["a_fk"]);
  const unusual = createSnapshot(
    [make({ ["__proto__"]: reference }), parent()],
    "mysql",
  );
  expect(Object.hasOwn(unusual.tables[0].indexes, "__proto__")).toBe(true);
  expect(parseSnapshot(serializeSnapshot(unusual))).toEqual(unusual);
});
