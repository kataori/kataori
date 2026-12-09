export type DatabaseDialect = "mysql" | "postgres";
/** Shared APIs default to MySQL; callers can select a dialect explicitly. */
export function getDialect(): DatabaseDialect {
  return "mysql";
}
