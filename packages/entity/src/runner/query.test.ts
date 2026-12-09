import { createSqlGenerator, QueryNodeKind, QExpr as qe } from "@kataori/db";
import type { Query } from "../types.js";
import { buildQuery, buildWriteLockQuery } from "./query.js";

const query: Query = {
  select: [qe.field("t", "id")],
  from: { tableName: "users", alias: "t" },
  join: [],
};
test("zero limit is rendered and invalid pagination fails before querying", () => {
  expect(buildQuery({ ...query, limit: 0 })).toContain("LIMIT 0");
  for (const value of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => buildQuery({ ...query, limit: value })).toThrow(
      "non-negative safe integer",
    );
    expect(() => buildQuery({ ...query, offset: value, limit: 5 })).toThrow(
      "non-negative safe integer",
    );
  }
  expect(() => buildQuery({ ...query, offset: 1 })).toThrow(
    "LIMIT is required",
  );
});
test.each(["mysql", "postgres"] as const)(
  "separates GROUP BY and HAVING and scopes PostgreSQL locks (%s)",
  (dialect) => {
    const generator = createSqlGenerator(dialect);
    const grouped = buildQuery(
      {
        ...query,
        groupBy: { kind: QueryNodeKind.GroupBy, cols: [qe.field("t", "id")] },
        having: qe.eq(qe.value(1), qe.value(1)),
      },
      generator,
    );
    expect(grouped).toContain(" GROUP BY ");
    expect(grouped).toContain(" HAVING ");
    const locked = buildQuery({ ...query, lock: "FOR UPDATE" }, generator);
    expect(
      locked.endsWith(
        dialect === "postgres" ? 'FOR UPDATE OF "t"' : "FOR UPDATE",
      ),
    ).toBe(true);
  },
);

test.each(["mysql", "postgres"] as const)(
  "write locking orders by all qualified primary key columns before the limit (%s)",
  (dialect) => {
    const sql = createSqlGenerator(dialect);
    const statement = buildWriteLockQuery(
      { ...query, limit: 2 },
      ["tenant_id", "id"],
      sql,
    );
    const alias = sql.escapeId("t");
    const suffix = dialect === "postgres" ? " OF " + alias : "";
    expect(statement).toContain(
      `ORDER BY ${alias}.${sql.escapeId("tenant_id")} ASC, ${alias}.${sql.escapeId("id")} ASC LIMIT 2 FOR UPDATE${suffix}`,
    );
  },
);
