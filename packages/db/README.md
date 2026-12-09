# @kataori/db

Shared SQL generation, database connections, and transaction support for Kataori. Requires Node.js 22 or later.

```ts
import { MysqlPoolClient } from "@kataori/db/mysql";
import { createSqlGenerator } from "@kataori/db";

const client = new MysqlPoolClient({ host: "localhost", database: "app" });
const sql = createSqlGenerator("mysql");
await client.withTransaction(async tx => {
  await tx.command`UPDATE users SET name = ${"Alice"} WHERE id = ${1}`;
});
await client.release();
```

Install `mysql2` for MySQL or `pg` for PostgreSQL in your application. Clients connect on demand and the application manages their lifecycle. For PostgreSQL, use `PostgresClient` from `@kataori/db/postgres`.

The SQL generator defaults to MySQL. Operations executed through a client use that client's dialect.

Import shared GraphQL utilities from `@kataori/db/graphql`. This entry point requires GraphQL.js 16 (16.14.2 or later) or 17 as an application dependency. The internal entry points are for communication between Kataori packages. Use public entry points in applications.

## Build predicates with QExpr

```ts
import { qe } from "@kataori/db";

const tenant = qe.field("p", "tenant_id");
const id = qe.field("p", "id");
const key = [tenant, id] as const;

const where = qe.and(
  qe.tupleIn(key, [[1, 10], [2, 20]]),
  qe.tupleCompare(key, ">", [1, 5]),
  qe.contains(qe.field("p", "title"), "10%_off"),
  qe.simpleWhere("p", { deleted_at: null }),
);
```

- `qe.tupleIn` matches entire column tuples. An empty candidate set matches no rows. `qe.tupleCompare` compares lexicographically in column order. Supply the same number and order of values as columns. `compileQuery` binds each value separately. For low-level comparisons against MySQL UUID columns, convert IDs to 16 bytes with `encodeUuid(id, "mysql")` from `@kataori/db/schema`. An `entityFromTable` runner accepts UUID strings directly.
- `qe.contains`, `startsWith`, `endsWith`, and their negations treat `%`, `_`, and `!` in input literally. For pattern matching, use `qe.like(field, "sale%")`. `%` matches any number of characters, `_` matches one, and `!%`, `!_`, and `!!` match the symbols themselves.
- `qe.notIn(field, subquery)` excludes values returned by a single-column subquery. For example, use `qe.notIn(id, { from: qe.table("archived_projects", [], "a"), select: [qe.field("a", "project_id")] })`. SQL `NOT IN` yields UNKNOWN for otherwise unmatched values if the candidates include NULL. Add `qe.isNotNull` inside the subquery to exclude NULL.
- `qe.not(condition)` negates the entire predicate. For example, `qe.not(qe.exists(query))` matches when no related row exists.
- `qe.and` and `qe.or` discard `undefined` and `null` arguments. Empty AND is true and empty OR is false. To show all rows when no search criteria are present, omit the OR predicate entirely.
- In `qe.simpleWhere`, `{ col: null }` and `{ col: ["=", null] }` produce `IS NULL`. `{ col: ["<>", null] }` produces `IS NOT NULL`.

### Null-safe comparisons and conditional aggregation

`qe.nullSafeEq(left, right)` is true when both values are NULL, false when only one is NULL, and otherwise uses ordinary equality. MySQL emits `<=>` and PostgreSQL emits `IS NOT DISTINCT FROM`.

Pass the following expression in `select` to count customers with paid orders. Each customer counts once regardless of order count.

```ts
const paidCustomers = qe.countDistinct(
  qe.caseWhen(
    qe.eq(qe.field("o", "status"), qe.value("paid")),
    qe.field("o", "customer_id"),
  ),
  "paid_customers",
);
```

Omitting the third argument of `qe.caseWhen(condition, thenValue, elseValue)` yields NULL for nonmatching rows. `qe.countDistinct(expression, alias?)` counts distinct non-NULL values. For a conditional sum, use `qe.fn("SUM", [qe.caseWhen(condition, amountColumn, qe.value(0))])`.

## Transaction timeouts and cancellation

`client.withTransaction(fn, { acquireTimeoutMs: 250, timeoutMs: 3000, signal })` accepts separate controls for connection acquisition through BEGIN, the overall deadline through the COMMIT response, and a request `AbortSignal`. `app.transaction` in `@kataori/entity` accepts the same options. Timing starts when the database client begins acquiring a transaction connection.

`TransactionInterruptedError.outcome` is `notStarted` before the callback runs, `rolledBack` after confirmed ROLLBACK, or `unknown` after an interrupted COMMIT or unconfirmed cleanup. After interruption, the client waits up to one second for active SQL and rollback, then discards the connection if cleanup remains unconfirmed. For `unknown` writes, verify the result by business key before retrying. [API and error details](../../docs/transactions.md#deadlines-and-cancellation)

## Shared table definitions

Define physical schemas with `table` and `column` from `@kataori/db/schema`. This entry point requires neither a database connection nor GraphQL.

```ts
import { column, table } from "@kataori/db/schema";
export const users = table("users", {
  id: column.bigint().autoIncrement(),
  name: column.varchar(100),
  deleted_at: column.timestamp().nullable(),
}, { primaryKey: ["id"] });
```

Available types include `column.tinyint()`, `smallint()`, `integer()`, `bigint()`, `varchar(length)`, `text()`, `boolean()`, `decimal(precision, scale)`, and `timestamp()`. Columns default to NOT NULL. Use `.nullable()` for NULL and `.default(value)` for literal defaults. Use the table's `primaryKey` array and declare indexes as `indexes: { indexName: { columns: [...], unique: true } }`.

Declare a named row-level CHECK constraint with `checks: { products_range: "minimum <= maximum" }`. Write its expression in the target database's SQL dialect. [Define and import CHECK constraints](../migration/README.md#check-constraints)

Declare foreign keys with `foreignKeys: { posts_author: { columns: ["authorId"], references: { table: "users", columns: ["id"] }, onDelete: "CASCADE" } }`. Composite keys, self-references, and cycles are supported. `@kataori/migration` validates targets and generates SQL. [Foreign-key options and constraints](../migration/README.md#foreign-keys)

BIGINT and DECIMAL use `string`. BIGINT can also read safe integer numbers and bigints. DECIMAL rejects number inputs because precision cannot be guaranteed. TIMESTAMP uses strings (ISO strings when the driver returns a Date), and BOOLEAN uses boolean. Timestamps map to MySQL DATETIME(6) and PostgreSQL TIMESTAMP(6) WITHOUT TIME ZONE. Configure a consistent connection timezone.

Identifiers may contain up to 63 letters, digits, and underscores and must begin with a letter or underscore. Use `entityFromTable` from `@kataori/entity` to expose a table and `@kataori/migration` to generate SQL diffs. Table definitions do not execute SQL.

`tinyint()` supports signed numbers from -128 to 127 and `smallint()` from -32768 to 32767. Both support `.autoIncrement()` and map to GraphQL Int. SMALLINT works on both databases. TINYINT is MySQL-only and fails explicitly when generating or reading a PostgreSQL snapshot. It has no implicit boolean conversion. MySQL integers accept `{ unsigned: true }`. `column.integer({ unsigned: true })` supports numbers from 0 to 4294967295, and `column.bigint({ unsigned: true })` supports decimal strings from 0 to 18446744073709551615. `mediumint()` is a MySQL 24-bit integer. Entity exposes INT UNSIGNED as GraphQL Float to represent its full range exactly, and BIGINT as ID.

PostgreSQL `column.char(n)`, `date()`, and `time(p?)` use strings. `real()` and `doublePrecision()` use numbers. Fractional-second precision ranges from 0 to 6. `column.timestamp().defaultNow()` uses database `CURRENT_TIMESTAMP`. `column.integer().autoIncrement()` generates `GENERATED BY DEFAULT AS IDENTITY`, `.autoIncrement("always")` generates `GENERATED ALWAYS AS IDENTITY`, and `.autoIncrement("serial")` generates SERIAL of the appropriate integer width.

Declare enums with `column.enum("order_state", ["draft", "paid"])`. PostgreSQL also supports `column.jsonb()`, `column.array(column.text())`, and `column.timestamptz()`. [SQL and TypeScript mappings and examples](../migration/README.md#enums-and-postgresql-specific-types)

`column.uuidv4()` and `column.uuidv7()` generate application-side UUIDs on create. Use `column.uuid()` for references. All use string values, stored as PostgreSQL UUID or MySQL BINARY(16). Generate an ID ahead of time with `users.columns.id.generate()`. Generation settings are excluded from physical snapshots. [Use UUIDs with GraphQL global IDs](../../docs/uuid-global-ids.md)

## Test rows and transactions

`createTestFactory(table)` from `@kataori/db/testing` builds rows matching a physical table with `build()` and `buildMany(count)`. Use `insert(tx, overrides)` to insert them. `withTestTransaction(client, callback)` rolls back even on success. The Entity and Migration `/testing` entry points re-export these helpers. [Entity examples](../entity/README.md#create-test-data)

The same `/testing` entry point exports `insertWithChildren` to create related parent and child rows in one transaction. Pass a `createSqlRecorder` logger to the client to inspect SQL text and statement counts per `capture`. [Create parent and child fixtures](../entity/README.md#create-parents-and-children-together) · [Record SQL](../entity/README.md#assert-sql-statement-counts)
