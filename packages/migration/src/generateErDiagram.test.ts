import { column, table } from "@kataori/db/schema";
import { generateErDiagram } from "./index.js";

test.each(["mysql", "postgres"] as const)(
  "renders composite and optional relationships on %s",
  (dialect) => {
    const parent = table(
      "parent",
      { tenant: column.integer(), id: column.integer() },
      { primaryKey: ["tenant", "id"] },
    );
    const child = table(
      "child",
      {
        z: column.text(),
        tenant: column.integer(),
        owner: column.integer(),
        manager: column.integer().nullable(),
      },
      {
        primaryKey: ["owner", "tenant"],
        foreignKeys: {
          owns: {
            columns: ["tenant", "owner"],
            references: { table: "parent", columns: ["tenant", "id"] },
          },
          manages: {
            columns: ["tenant", "manager"],
            references: { table: "parent", columns: ["tenant", "id"] },
          },
        },
      },
    );
    const result = generateErDiagram({ dialect, tables: [parent, child] });
    expect(result).toBe(
      generateErDiagram({ dialect, tables: [child, parent] }),
    );
    expect(result).toContain(
      '    "child" {\n        text z\n        integer tenant PK, FK\n        integer owner PK, FK\n        integer manager FK',
    );
    expect(result).toContain(
      '"parent" ||--o| "child" : "owns (tenant, id to tenant, owner)"',
    );
    expect(result).toContain(
      '"parent" |o..o{ "child" : "manages (tenant, id to tenant, manager)"',
    );
  },
);

test("handles self-references, a unique subset, reserved identifiers, and isolated tables", () => {
  const nodes = table(
    "end",
    {
      id: column.integer(),
      owner: column.integer(),
      local: column.integer(),
      region: column.integer(),
      PK: column.array(column.text()),
      root: column.integer().nullable(),
    },
    {
      primaryKey: ["id"],
      indexes: {
        pair: { columns: ["region", "id"], unique: true },
        one: { columns: ["owner"], unique: true },
      },
      foreignKeys: {
        parent: {
          columns: ["owner", "local"],
          references: { table: "end", columns: ["region", "id"] },
        },
        root_fk: {
          columns: ["root"],
          references: { table: "end", columns: ["id"] },
        },
      },
    },
  );
  const isolated = table("direction", { id: column.uuid() });
  const result = generateErDiagram({
    dialect: "postgres",
    tables: [nodes, isolated],
  });
  expect(result).toContain('"direction" {\n        uuid id\n    }');
  expect(result).toContain("integer owner FK, UK");
  expect(result).toContain("integer region\n");
  expect(result).toContain("text[] `PK`");
  expect(result).toContain(
    '"end" ||..o| "end" : "parent (region, id to owner, local)"',
  );
  expect(result).toContain('"end" |o..o{ "end" : "root_fk (id to root)"');
  expect(generateErDiagram({ dialect: "mysql", tables: [] })).toBe(
    "erDiagram\n",
  );
  expect(
    generateErDiagram({
      dialect: "mysql",
      tables: [table("t", { n: column.bigint({ unsigned: true }) })],
    }),
  ).toContain("bigint_unsigned n");
});
