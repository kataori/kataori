import { QExpr } from "./dsl/factory.js";
import { createSqlGenerator } from "./sqlGenerator.js";

const postgres = createSqlGenerator("postgres");
const tableInfo = {
  users: {
    identifiableKeys: ["user_id"],
    identifiableFields: ["id"],
    columnMap: { id: "user_id", name: "displayName" },
  },
};

test("escapes PostgreSQL values without MySQL backslash semantics", () => {
  expect(postgres.escape("O'Reilly\\'; DROP TABLE users; --")).toBe(
    "E'O''Reilly\\\\''; DROP TABLE users; --'",
  );
  expect(postgres.escapeId('schema.Mixed"Case')).toBe('"schema"."Mixed""Case"');
  expect(postgres.escape(false)).toBe("FALSE");
  expect(postgres.escape(null)).toBe("NULL");
  expect(() => postgres.escape("a\0b")).toThrow("NUL");
  expect(() => postgres.escape(Infinity)).toThrow("finite");
});

test("uses RETURNING, DEFAULT VALUES and explicit PostgreSQL conflict targets", () => {
  expect(
    postgres.create(
      { table: "users", fields: [], entities: [[]], returning: "user_id" },
      tableInfo,
    ),
  ).toBe(
    'INSERT INTO "users" DEFAULT VALUES RETURNING "user_id" AS "__kataori_insert_id"',
  );
  const sql = postgres.create(
    {
      table: "users",
      fields: ["id", "name"],
      entities: [[1, "Ada"]],
      upsert: ["displayName"],
      returning: "user_id",
    },
    tableInfo,
  );
  expect(sql).toContain(
    'ON CONFLICT ("user_id") DO UPDATE SET "displayName" = EXCLUDED."displayName"',
  );
  expect(
    postgres.create(
      { table: "users", fields: ["name"], entities: [["Ada"]], ignore: true },
      tableInfo,
    ),
  ).toContain("ON CONFLICT DO NOTHING");
  expect(
    postgres.create(
      {
        table: "users",
        fields: ["name"],
        entities: [["Ada"]],
        upsert: ["displayName"],
        conflictColumns: ["displayName"],
      },
      tableInfo,
    ),
  ).toContain('ON CONFLICT ("displayName")');
});

test("quotes SQL aliases and preserves conditions, zero limits and root-only row locks", () => {
  const field = QExpr.field("u", "userId");
  const query = {
    select: [field],
    from: QExpr.table("users", [], "u"),
    where: QExpr.eq(field, QExpr.value(1)),
    limit: 0,
    lock: "FOR UPDATE" as const,
  };
  expect(postgres.query(query)).toBe(
    'SELECT "u"."userId" FROM "users" AS "u" WHERE "u"."userId"  = 1 LIMIT 0 FOR UPDATE OF "u"',
  );
});
