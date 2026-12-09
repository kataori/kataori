/** Strategies for cursor pages ordered by an aggregate field. */
export const aggregatePageStrategy = Object.freeze({
  /** Sort parents by their scoped aggregate values (default). */
  standard: "standard",
  /**
   * On MySQL 8 and PostgreSQL, use a child index for numeric MAX descending with NULLs last,
   * breaking ties by descending parent key. Specify nulls: "last" on PostgreSQL.
   * Applies to direct one-to-many relations with single-column primary keys.
   * Index the child table on (value, foreign key) to find candidates and on (foreign key, value)
   * to check each parent's scoped maximum. Simple aggregate filters are reapplied to candidates.
   * Use standard aggregation for unsupported queries or when scanning 512 child rows cannot
   * establish the page order including the lookahead row.
   */
  childIndex: "childIndex",
} as const);

export type AggregatePageStrategy =
  (typeof aggregatePageStrategy)[keyof typeof aggregatePageStrategy];
