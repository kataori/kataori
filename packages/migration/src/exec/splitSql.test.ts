import { splitSql } from "./splitSql.js";

test.each(["mysql", "postgres"] as const)(
  "%s preserves semicolons in literals, doubled quotes and quoted names",
  (dialect) => {
    expect(
      splitSql(
        "/* before */ INSERT INTO \"things;1\" VALUES ('a; it''s'); -- tail\n SELECT 2;",
        dialect,
      ),
    ).toEqual(["INSERT INTO \"things;1\" VALUES ('a; it''s')", "SELECT 2"]);
  },
);
test("Postgres dollar quotes, escape strings and nested comments", () => {
  expect(
    splitSql(
      "/* outer /* inner */ done */ SELECT $tag$a;b$tag$; SELECT E'a\\';b';",
      "postgres",
    ),
  ).toEqual(["SELECT $tag$a;b$tag$", "SELECT E'a\\';b'"]);
});
test("MySQL backslash quotes and hash comments", () => {
  expect(
    splitSql("# before\nSELECT 'a\\';b'; SELECT `semi;colon`;", "mysql"),
  ).toEqual(["SELECT 'a\\';b'", "SELECT `semi;colon`"]);
});
test.each([
  "SELECT 'oops",
  "SELECT $$oops",
  "/* oops",
  "BEGIN;",
  "/* x */ COMMIT;",
  "SET autocommit=0;",
  "CREATE FUNCTION f() RETURNS INT RETURN 1;",
  "/*! COMMIT */;",
])("rejects malformed or session-changing SQL: %s", (value) => {
  expect(() => splitSql(value, "postgres")).toThrow();
});

test.each(["\n", "\r", "\r\n"])(
  "preserves PostgreSQL literal continuation across a line comment (%j)",
  (newline) => {
    expect(
      splitSql(
        "SELECT 'a'-- comment;" + newline + "'b'; SELECT 2;",
        "postgres",
      ),
    ).toEqual(["SELECT 'a'" + newline + "'b'", "SELECT 2"]);
  },
);
