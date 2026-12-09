# @kataori/entity

Typed entities, runners, GraphQL, context scopes, and nested writes. Use this package independently of Kataori migrations and code generation. Add GraphQL.js 16 (16.14.2 or later) or 17 to your application's dependencies.

```ts
import { createKataori, EntityBuilder, gql } from "@kataori/entity";
import { MysqlPoolClient } from "@kataori/db/mysql";

const User = new EntityBuilder("User", "users", "id")
  .addColumn("id", gql.type("Int"), Number)
  .addColumn("name", gql.type("String"), String)
  .defaultSelection(["id", "name"])
  .build();

const client = new MysqlPoolClient({ database: "app" });
const app = createKataori({ entities: { User }, client });
try {
  const user = await app.run({}, () => app.runner("User").findById(1));
  console.log(user);
} finally {
  await client.release();
}
```

Requires Node.js 22 or later and `graphql`. For the MySQL example, install `mysql2` and create the database table in your application.

Pass the execution context to `app.run(ctx, callback)`. Use an empty object, as above, when no context values are needed.

Supply a `client`, client factory, or `runner.withClient(client)` for database access. Entity and GraphQL schema definitions require no connection. Operations that access the database fail without one.

To reuse a selection, define `const target = app.runner("User").select(["id"])`. Passing it to `fetch({ target })` infers `{ id: number }[]` for the User above. [Runner type inference](../../docs/entity-builder.md#runner-type-inference) includes nested selections and named result types.

Use `QExpr` from `@kataori/db` for SQL predicates. Standalone and nested writes share entity tenant settings and timestamp management.

The repository's `docs/ai-guide.md` shows the current API in a minimal example from DDL through entities and services.

Define writes with `.write({ create, update })`, then call `runner("User").update({ data: { id: 1, name: "Bob" } })` for a primary-key update. Include every physical primary-key column in `data`. For conditional or bulk updates, use `updateWhere({ data: { name: "Bob" }, where })`. Both apply the entity's scopes.

`updateOrThrow({ data })` throws `EntityNotFoundError` for missing targets and succeeds when assigning an unchanged value. `updateOrThrow({ data: { id: 1, name: "Bob" }, returning: ["id", "name"] })` returns the updated entity with the selected type. `update({ returning })` returns null for a missing row. Existence checks, updates, and readback share a transaction and readback failure rolls it back.

## Create test data

Pass the physical table used by `entityFromTable` to `createTestFactory(table, defaults?)` from `@kataori/entity/testing`. Its typed `build` function needs no connection. Create a fresh factory per test to start the sequence at 1.

```ts
import assert from "node:assert/strict";
import { column, table } from "@kataori/db/schema";
import { createTestFactory, withTestTransaction } from "@kataori/entity/testing";

const users = table("users", {
  id: column.integer().autoIncrement(),
  name: column.varchar(100),
}, { primaryKey: ["id"] });
const user = createTestFactory(users, n => ({ name: `user-${n}` }));
const makeUser = user.build;
const ada = makeUser({ name: "Ada" });
const [first, second] = user.buildMany(2); // user-2, user-3

// Use the app from the example above and a test database with a users table.
await withTestTransaction(client, async tx => {
  const { insertId } = await user.insert(tx, { name: ada.name });
  const saved = await app.run({}, () =>
    app.runner("User").withClient(tx).findById(Number(insertId)),
  );
  assert.equal(saved?.name, "Ada");
});
```

Values take precedence in this order: row overrides, factory `defaults(n)`, then column defaults or type-specific samples. The column's `parse` validates each value. UUIDs are generated per row. Use `defaults` for unique values and business rules, and supply the parent's key for required foreign keys. `insert` writes directly to the physical table, letting the database supply omitted auto-increment and SQL defaults. To test entity write checks, construct create input from `build()` and call the ordinary runner's `create`.

`withTestTransaction` returns the callback result and rolls back on success or failure. Await every SQL call and pass the same `tx` to runners and factories. Rollback covers transactional DML on that connection. It cannot undo sequence consumption, writes on other connections, or external notifications.

### Generate Japanese test data with Faker

Run `yarn add -D @faker-js/faker@10` in the consuming app. Use Faker for names and the factory sequence for unique columns such as email addresses. This example also generates UUIDs with Faker so the same seed reproduces all three rows.

```ts
import assert from "node:assert/strict";
import { Faker, ja, en } from "@faker-js/faker";
import { column, table } from "@kataori/db/schema";
import { createTestFactory } from "@kataori/entity/testing";

const customers = table("customers", {
  id: column.uuidv4(), name: column.varchar(100), email: column.varchar(255),
}, { primaryKey: ["id"], indexes: { customers_email: { columns: ["email"], unique: true } } });

function customerFactory(seed: number) {
  const faker = new Faker({ locale: [ja, en] });
  faker.seed(seed);
  return createTestFactory(customers, n => ({
    id: faker.string.uuid(),
    name: faker.person.fullName(),
    email: `user-${n}@example.test`,
  }));
}

const rows = customerFactory(42).buildMany(3);
assert.deepEqual(rows, customerFactory(42).buildMany(3));
```

A fresh factory per test isolates randomness and sequences across parallel tests. Override a specific value with `build({ name: "Hanako Yamada" })`. Match the Faker version and generation order for reproducibility. Supply a fixed reference date when generating time-dependent data. [Faker reproducibility](https://fakerjs.dev/guide/usage#reproducible-results)

### Create parents and children together

When the child table declares a reference to its parent in `foreignKeys`, `insertWithChildren` inserts the parent first and passes its key to every child. To attach two posts to the `users` table above:

```ts
import { insertWithChildren } from "@kataori/entity/testing";

const posts = table("posts", {
  id: column.uuidv7(), author_id: column.integer(), title: column.text(),
}, {
  primaryKey: ["id"],
  foreignKeys: {
    posts_author: { columns: ["author_id"], references: { table: users.name, columns: ["id"] } },
  },
});

await withTestTransaction(client, async tx => {
  const { parent, children } = await insertWithChildren(tx, {
    parent: user,
    values: { name: "Ada" },
    children: createTestFactory(posts),
    rows: [{ title: "Draft" }, { title: "Published post" }],
  });
  assert.deepEqual(children.map(post => post.author_id), [parent.id, parent.id]);
});
```

If multiple constraints reference the same parent, choose one by name, such as `foreignKey: "posts_author"`. Composite foreign keys map in definition order. Supplying an automatically assigned foreign key in `rows` raises an error. Pass a transaction from `withTestTransaction`, `client.withTransaction`, or a migration seed. Child validation or INSERT failure rolls back the parent as well.

For a single row, use `await user.insertRow(tx, { name: "Ada" })`. The result includes fixture values, the generated key, and schema defaults. Read the row back with SELECT to verify values changed by database triggers.

### Assert SQL statement counts

Pass the `logger` from `createSqlRecorder()` as the database client's second argument. After preparing fixtures, wrap only the runner operation being measured in `capture`.

```ts
import { createSqlRecorder } from "@kataori/entity/testing";

const recorder = createSqlRecorder();
const measuredClient = new MysqlPoolClient({ database: "test" }, recorder.logger);
try {
  const measured = await recorder.capture(() =>
    app.run({}, () => app.runner("User").withClient(measuredClient).fetch({ target: ["id"] })),
  );
  assert.equal(measured.count, 1, measured.statements.join("\n"));
  assert.doesNotMatch(measured.statements[0], /posts/i);
} finally {
  await measuredClient.release();
}
```

`result` holds the callback result and `statements` lists the SQL the client attempted. Inspect the SQL text to detect extra joins or subqueries even when counts match. Parameterized SQL excludes bound values. Driver-internal BEGIN, COMMIT, and ROLLBACK are excluded. Concurrent captures are independent. Nested captures also contribute to the outer capture.

## Validate values on write

Pass `{ column?, check }` as the fourth argument to `addColumn` to validate values assigned on create and update. For checks spanning columns, use EntityBuilder's `.check((values, { operation, ctx, getValues }) => ...)`. This price range example allows either bound to be updated independently.

```ts
type RateInput = { label: string; minimum: number; maximum: number };

const Rate = new EntityBuilder("Rate", "rates", "id")
  .addColumn("label", gql.type("String"), String, {
    column: "display_name",
    check: value => typeof value === "string" && value.trim().length > 0,
  })
  .check(async (values, { operation, getValues }) => {
    if (operation === "update" && values.minimum === undefined && values.maximum === undefined)
      return true; // Only the display name is being updated.
    const { minimum, maximum } = await getValues("minimum", "maximum");
    return typeof minimum === "number" && typeof maximum === "number"
      && minimum <= maximum;
  })
  .write({
    create: ({ label, minimum, maximum }: RateInput) =>
      ({ display_name: label, minimum, maximum }),
    update: ({ label, ...bounds }: Partial<RateInput>) =>
      label === undefined ? bounds : { ...bounds, display_name: label },
  })
  .build();
```

Checks receive physical column names and values from `.write()`, including automatically assigned values and relation foreign keys. Column checks run before entity checks, before issuing the write SQL. Partial updates skip omitted columns and validate explicit `null`. Both check types can request multiple physical columns through `getValues(...names)` in their second argument. The result is keyed by column name, including for one column: `const { maximum } = await getValues("maximum")`. Current assignments, including `null`, take precedence. On create, requested columns must have assigned or application-generated values. Missing ones raise `BAD_USER_INPUT`.

Checks apply to `create`, `update`, `updateWhere`, nested writes, and foreign-key updates from `connect`. Only when an update needs stored values does it issue `SELECT ... FOR UPDATE` on scoped rows in the same transaction. It reads all columns once and reuses them across subsequent `getValues` calls. Nested updates and `connect` reuse already locked rows. This read requires a transaction-capable client.

`updateWhere` runs a check once when assigned values suffice. When stored values are needed, it checks each target row and updates the set only if all rows pass. Multiple `.check()` functions run in registration order and may be synchronous or asynchronous. Returning `false` raises `BAD_USER_INPUT`. Throwing a custom error propagates it to the caller.

### Deadlocks during concurrent updates

Bulk updates reading stored values via `getValues`, nested updates, and `connect` fetch rows with `SELECT ... ORDER BY <primary key> ASC ... FOR UPDATE`. Composite keys sort by all columns in definition order. This encourages consistent row access for overlapping writes. MySQL InnoDB also locks index entries scanned according to the execution plan, so SQL sort order cannot guarantee lock acquisition order. [Locks set by InnoDB](https://dev.mysql.com/doc/refman/8.4/en/innodb-locks-set.html)

Transactions updating `id=1 → 2` and `id=2 → 1` in separate calls may wait on each other and deadlock. Use a consistent order across tables and primary keys in application code. Checks hold locks while running, so perform long waits such as external API calls outside this section.

The database aborts one transaction on deadlock. MySQL `ER_LOCK_DEADLOCK` and PostgreSQL `40P01` propagate to the caller. For operations safe to repeat, catch these errors outside the transaction and retry the whole transaction with a short delay and an attempt limit.

## Build entities from the database schema

Select public columns explicitly from a table defined with `@kataori/db/schema`. The entity inherits their types, decoders, and primary key.

```ts
import { column, table } from "@kataori/db/schema";
import { entityFromTable } from "@kataori/entity";

const users = table("users", {
  id: column.bigint().autoIncrement(),
  name: column.varchar(100),
  private_note: column.text().nullable(),
}, { primaryKey: ["id"] });

const User = entityFromTable("User", users, ["id", "name"])
  .defaultSelection(["id", "name"])
  .build();
```

Here `id` is a `string` and `findById("1")` inherits that type. The omitted `private_note` is not exposed as a field. You can build multiple entities from one table and use `.scope()`, `.addEntityField()`, `.write()`, and other builder methods. Configure write permissions and handlers explicitly. The table must have a primary key.

PostgreSQL `jsonb` maps to `JsonValue` (GraphQL JSON scalar), `array` to an array of its element type, and `timestamptz` to an offset-bearing string. JSONB arrays also return a GraphQL JSON scalar. On both databases `enum` becomes a TypeScript union of labels and GraphQL String. [Column definitions and write examples](../migration/README.md#enums-and-postgresql-specific-types)

Automatic GraphQL types are Int for TINYINT, SMALLINT, MEDIUMINT, and signed INTEGER, Float for INT UNSIGNED, REAL, and DOUBLE PRECISION, ID for BIGINT and UUID, Boolean for BOOLEAN, and String for other ordinary columns. For custom scalars or different representations, omit the column from the selection and define it with `.addColumn()`. On a UUID column, `.globalId("id", UserID)` retains GraphQL type `ID` and prefixes output values. Computed fields outside the physical schema and entity scopes do not affect migration diffs.

## GraphQL Global ID

Expose `user:<uuid>` in GraphQL and store only the UUID in primary and foreign keys. Choose a unique prefix per resource. Keeping the prefix stable preserves public IDs across GraphQL type renames.

See [UUIDs and global IDs](../../docs/uuid-global-ids.md) for UUID-generating schemas, create calls, and GraphQL query and mutation examples.

### Automatic encoding and decoding by type

```ts
const UserID = gql.globalId("User", "user");
const User = entityFromTable("User", users, ["id", "name"])
  .globalId("id", UserID)
  .build();
const app = createKataori({ entities: { User }, types: [UserID], client });

app.query("user", {
  args: { id: gql.type(UserID) },
  type: gql.type("User", false, true),
  resolve: ({ args, runner }) => runner("User").findById(args.id),
});
```

The GraphQL variable type is `UserID!`. Passing `user:<uuid>` supplies only the UUID to `findById(args.id)`. Clients can pass a returned `user.id` directly as the next variable. Input is decoded to its raw string before operation `decode`, `check`, or `guards`. Using the same type for results or subscription events automatically restores the public ID. `gql.type(UserID, true, true)` applies conversion to every element of the nullable list `[UserID!]`.

For a custom public format, use `gql.defineScalar(name, { validate, decode, encode })`. Input runs `decode` then `validate` before reaching the resolver. Output runs `validate` then `encode` on the resolver result. GraphQL may also decode inline arguments during validation, so conversions must be synchronous and free of side effects. [Convert between strings and bigint with `gql.defineScalar`](../../docs/entity-builder.md#gqldefinescalar)

Define an `input` or `union` with `gql.defineType` to group filters in one argument or return different object types depending on the result. [Search query example](../../docs/entity-builder.md#accept-an-input-and-return-a-union)

### Expose BIGINT as `ord_9007199254740993`

`gql.bigintId("Order", "ord")` defines the GraphQL `OrderID` type. Use it for both arguments and output fields so clients can use the returned ID directly for later lookups and updates.

```ts
const orders = table("orders", { id: column.bigint() }, { primaryKey: ["id"] });
const OrderID = gql.bigintId("Order", "ord");
const Order = entityFromTable("Order", orders, ["id"])
  .globalId("id", OrderID)
  .defaultSelection(["id"])
  .build();

const app = createKataori({ entities: { Order }, types: [OrderID], client });
app.query("order", {
  args: { id: gql.type(OrderID) },
  type: gql.type("Order", false, true),
  resolve: ({ params, runner }) => runner("Order").findById(params.id),
});
```

With `{ order(id: "ord_9007199254740993") { id } }`, the resolver receives decimal string `"9007199254740993"`, the SQL column holds BIGINT `9007199254740993`, and the response ID is `"ord_9007199254740993"`. Mutations using the same argument type can write the decoded value directly.

Outside GraphQL, `OrderID.encode("9007199254740993")` and `OrderID.decode("ord_9007199254740993")` use the same validation.

The numeric part ranges from `0` to `9223372036854775807`. Wrong prefixes, signs, extra leading zeros, and out-of-range values fail before the resolver runs.

## Paginate lists

`await app.run({}, () => app.runner("User").fetchPage({ target: ["id", "name"], limit: 20, offset: 0 }))` returns `{ items, hasNextPage }`. Supply a positive integer `limit`. It fetches one extra parent to detect the next page without a count query. Relations, scopes, and `where` work as in fetch. All parent primary-key columns in ascending order are appended to the specified sort. Advance offset by limit for the next page.

### Continue with a cursor

Use `fetchCursorPage` for lists subject to insertions and deletions. Omit `after` on the first call, then pass the previous `nextCursor` unchanged. A null `nextCursor` marks the final page.

```ts
const users = app.runner("User");
const options = {
  target: users.select(["name"]),
  limit: 20,
  orderBy: [{ column: "created_at", direction: "DESC" }],
} as const;
const first = await app.run(ctx, () => users.fetchCursorPage(options));
if (first.nextCursor !== null) {
  const second = await app.run(ctx, () =>
    users.fetchCursorPage({ ...options, after: first.nextCursor }),
  );
  renderUsers(second.items);
}
```

- For entities built with `entityFromTable`, `orderBy: [{ column: "created_at" }]` infers column names from the shared table, including unexposed physical columns. Use `{ field: "maxItemAmount" }` for a named aggregate.
- List parent columns and directions in priority order in `orderBy`. In the example, a descending primary key follows `created_at DESC` to break ties. Missing key columns inherit the final specified direction. Unspecified per-column directions use the page `direction`, defaulting to `ASC`.
- Omitting `orderBy` pages by primary key in definition order, including composite keys. You may omit keys from `target`. `limit` counts parents and every selected child is fetched. If a parent disappears while relations load, fewer rows may return. Use `nextCursor` to determine whether more pages exist.
- Use the same filters and order on every page. `where` and scopes apply each time. The Base64URL cursor contains boundary keys. Authorization relies on application context and scopes.
- Paging continues if the boundary row is deleted. New rows appear if they sort after the boundary. Set `nulls: "first" | "last"` per key or use the database default. For example, `orderBy: [{ field: "maxItemAmount", direction: "DESC", nulls: "last" }]` places orders without lines last on both databases. Keep NULL order consistent across pages. Changes to sort or filter values between requests can move rows into or out of the list.
- Use `fetchPage` for arbitrary `sort` or page-number navigation. `fetchCursorPage` rejects `offset`, `sort`, `groupBy`, `having`, and `lock`. Invalid cursors and cursors for another entity or direction raise `TypeError`.

### Filter parents by related row existence

This example fetches orders with at least one `items` row whose amount is 1,000 or more.

```ts
const orders = await app.run(ctx, () =>
  app.runner("Order").fetch({
    target: ["id"],
    where: ({ some }) =>
      some("items", ({ field }) => qe.gte(field("amount"), qe.value(1000))),
  }),
);
```

`some("items", predicate)` requires at least one matching line and `none("items", predicate)` requires zero. Omit the predicate to test only for existence. Child callbacks can follow deeper relations with `some` and `none`.

On entities created by `entityFromTable`, `field()` completes physical column names from the shared table, including columns hidden from GraphQL. Inside `some` and `none`, it switches to the registered target entity's columns. A manually defined `EntityBuilder` accepts arbitrary physical column names.

SQL uses correlated `EXISTS` / `NOT EXISTS`, including join conditions and target scopes. Multiple matching lines do not change parent counts or page boundaries. Selecting lines in `target` loads all in-scope lines for the qualifying order. Tenant and soft-delete scopes and explicit `scopes` options also apply to the existence check.

UUID columns defined by `entityFromTable` support `qe.startsWith(field("id"), "019")` and `qe.like`. Pattern searches use `BIN_TO_UUID` on MySQL and `CAST(... AS text)` on PostgreSQL. For a complete UUID, `qe.eq` compares the column directly and can use its index.

### Sort parents by relation aggregates

To order by the highest line amount, first define the `items` relation, then add an aggregate to the order with `addAggregateField`. `column` is the target table's physical column name.

```ts
const Order = new EntityBuilder("Order", "orders", "id")
  .addColumn("id", gql.type("Int"), Number)
  .addEntityField("items", Item, {
    array: true,
    condition: (order, item) =>
      qe.eq(qe.field(order, "id"), qe.field(item, "order_id")),
  })
  .addAggregateField(
    "maxItemAmount",
    gql.type("String", false, true),
    { relation: "items", op: "max", column: "amount" },
    (amount) => amount === null ? null : String(amount),
  )
  .addAggregateField("itemCount", gql.type("Int"), { relation: "items", op: "count" }, Number)
  .addAggregateField("paidItemCount", gql.type("Int"), {
    relation: "items",
    op: "count",
    where: ({ field }) => qe.eq(field("status"), qe.value("paid")),
  }, Number)
  .build();

const page = await app.run(ctx, () =>
  app.runner("Order").fetchCursorPage({
    target: ["id", "maxItemAmount", "itemCount"],
    orderBy: [{ field: "maxItemAmount", direction: "DESC" }],
    limit: 20,
  }),
);
```

- GraphQL and runners can select `maxItemAmount` and `itemCount` like ordinary fields. Omit them from `target` when used only for sorting. Selection, sorting, and cursor boundaries share the same aggregate value. Display-only parent aggregates such as `itemCount` run after selecting the orders to return, excluding the extra lookahead row. Ordering uses the database aggregate even when the example returns amounts as strings.
- `min`, `max`, `sum`, and `avg` return NULL for an empty set or all-NULL values. `count` counts rows without a column and non-NULL values with one. `{ relation: "items", op: "countDistinct", column: "product_id" }` counts distinct products per order, excluding NULL and returning zero for an empty set. The final argument converts the database result to the GraphQL type.
- `where` applies only to that aggregate. For three lines including two paid ones, `items` returns three lines, `itemCount` is 3, and `paidItemCount` is 2. The predicate is evaluated when the aggregate is selected or used for sorting. Passing the target entity object enables physical-column inference for aggregate columns and `field()` inside `where`. A relation declared using only another entity's string name accepts arbitrary aggregate column names at definition time.
- Aggregates apply the relation's join condition and target scope. Selecting other relations does not change their values. Changes to lines between pages may change an order's position.

### Specify database primary-key types on manual entities

In `primaryKey`, supply a column definition from `@kataori/db/schema` for each physical primary-key column. You can reuse `orders.columns.id` directly. Entities from `entityFromTable` inherit these definitions automatically.

The following composite key combines integer `tenant_id` and BIGINT `order_id`, allowing callers to pass a public ID directly to the runner by reusing the [BIGINT scalar](#expose-bigint-as-ord_9007199254740993) conversion.

```ts
import { column } from "@kataori/db/schema";
import { createQueryRunner, EntityBuilder, gql } from "@kataori/entity";

const OrderID = gql.bigintId("Order", "ord");
const Order = new EntityBuilder("Order", "orders", ["tenant_id", "order_id"])
  .primaryKey({
    tenant_id: column.integer(),
    order_id: {
      column: column.bigint(),
      parse: OrderID.decode,
    },
  })
  .addColumn("name", gql.type("String"), String)
  .defaultSelection(["name"])
  .build();

const orders = createQueryRunner({ Order }, { client })("Order");
await orders.findByIds([{ tenant_id: 1, order_id: "ord_9007199254740993" }]);
```

A GraphQL argument using `gql.type(OrderID)` already strips the prefix. If that decoded value goes directly to the runner, declare just `order_id: column.bigint()`.

A bare column definition uses its value type as lookup input. For example, `column.integer()` accepts a `number` and `column.bigint()` uses a decimal string to preserve digits. With `{ column, parse }`, input is inferred from the synchronous parser's argument and its result is validated by `column.parse`. Out-of-range BIGINT and excessively precise DECIMAL values fail before SQL. `primaryKey({ id: parser })` is also supported.

Ordinary MySQL batch lookups can join integer, UUID, and DECIMAL keys with known column definitions using ordinals. BIGINT and DECIMAL comparisons use exact numeric types and string comparisons retain the source column's collation.

### Look up multiple primary keys

`findByIds` returns results in input order. Duplicate IDs receive a result at every position. Missing or scoped-out rows yield `null`. An empty array issues no SQL.

```ts
const users = app.runner("User");
const [b, a, bAgain, missing] = await app.run(ctx, () =>
  users.findByIds([2, 1, 2, 999], { target: ["name"] }),
);
```

Key types, composite key objects, default selections, transactions, and scopes match `findById`. Keys may be omitted from `target`. Identical keys are grouped and each batch (`batchSize`, default 500) assigns input ordinals and uses a `LEFT JOIN` with the scoped results. Database key comparisons preserve matches for alternative representations of the same row. Reads requiring per-ID evaluation, including locks, window functions, and predicates containing arbitrary SQL, combine individual queries with `UNION ALL`. Independent relation branches may be loaded separately as in ordinary relation reads.

### Filter parents by aggregate values

This example fetches orders with at least three paid lines in descending order of paid line count.

```ts
const page = await app.run(ctx, () =>
  app.runner("Order").fetchCursorPage({
    target: ["id", "paidItemCount"],
    where: ({ aggregate }) => qe.gte(aggregate("paidItemCount"), qe.value(3)),
    orderBy: [{ field: "paidItemCount", direction: "DESC" }],
    limit: 20,
  }),
);
```

`aggregate()` references an aggregate defined on the current entity and applies its predicate and target scope. Comparisons use the database value. For an empty set COUNT returns 0 and MAX and similar aggregates return NULL. Use `qe.isNull(aggregate("maxItemAmount"))` to test for NULL. Inside `some` and `none`, use aggregate names from the related entity.

The example computes each parent's aggregate with `CROSS JOIN LATERAL` and shares its value across filtering, display, cursor boundaries, and ordering. For filtering alone, omit the aggregate from `target`. The same predicate works with `count` and `exists`.

If `target: ["id"]` and orders sort by ID, the query needs only to find a third paid line. For standalone `qe.gte(aggregate("paidItemCount"), qe.value(3))`, Entity applies the relation predicate and scope and emits `EXISTS (SELECT 1 ... LIMIT 1 OFFSET 2)`, allowing the scan to stop at the third match. This optimization requires a column-free `count` and a positive safe integer. Selecting the count, paging by aggregate order, compound predicates, fetching related rows, and locking reads use regular aggregation.

### Accelerate highest-amount pages with a child index

This example orders by the highest amount among orders with at least three paid lines. Set `aggregatePageStrategy` per list on `fetchCursorPage`. The default is `aggregatePageStrategy.standard`.

```ts
import { qe } from "@kataori/db";
import { aggregatePageStrategy } from "@kataori/entity";

const page = await app.run(ctx, () =>
  app.runner("Order").fetchCursorPage({
    aggregatePageStrategy: aggregatePageStrategy.childIndex,
    target: ["id", "maxItemAmount", "itemCount"],
    where: ({ aggregate }) => qe.gte(aggregate("paidItemCount"), qe.value(3)),
    orderBy: [{ field: "maxItemAmount", direction: "DESC", nulls: "last" }],
    limit: 20,
    after,
  }),
);
```

- **Indexes.** Add `(amount, order_id)` for finding expensive lines and `(order_id, amount)` for verifying each order's maximum. For `paidItemCount` filtered by `status = 'paid'`, `(order_id, status)` can support the paid count. No stored aggregates are required.
- **Eligibility.** MySQL 8 and PostgreSQL support descending numeric `MAX`, NULL last, with descending parent primary key for ties. Specify `nulls: "last"` on PostgreSQL because descending order defaults to NULL first. This supports direct one-to-many relations with single-column primary keys. NULL first, composite keys, fetching relations at the same time, and predicates containing arbitrary SQL use the standard strategy.
- **Results and cursors.** Both strategies produce identical results and cursors. The child index scans up to 512 lines for candidate parents, then verifies their original parent filters and scoped maxima. If it cannot confirm `limit + 1` rows including lookahead, the same SQL falls back to standard aggregation. High amounts concentrated in a few orders or selective aggregate filters can add scanning cost without yielding enough candidates.

With the same `where`, scopes, and `orderBy`, pass a `nextCursor` from `standard` as `after` for `childIndex`. Benchmark both the first page and frequently visited deeper pages in your application. [p95 measurements and strategy selection](../../docs/entity-performance.md#paging-by-highest-amount-with-an-aggregate-filter)

## Decode arguments and check permissions

**Use `decode` to transform arguments, `check` to validate input, and `guards` to enforce permissions.** After GraphQL receives a query, mutation, or subscription's arguments, execution proceeds through `decode → check → guards → resolve` (or `subscribe`). Use `decode(args)` to convert public IDs or normalize strings. Later hooks receive its result as `params`, which defaults to `args` when decode is omitted.

This mutation renames a project. Define application error codes in a module shared between server and client. [Example project-error-code.ts](../../examples/playground/project-error-code.ts)

The server builds `ctx.editableProjectIds` from the authenticated user's permissions. `projects.rename(id, name)` is the application's persistence function.

```ts
import { globalId, gql } from "@kataori/entity";
import { errorCode } from "./project-error-code.js";
import { GraphQLError } from "graphql";

app.mutation("renameProject", {
  type: gql.type("String"),
  args: { id: gql.type("ID"), name: gql.type("String") },
  decode: ({ id, name }) => ({
    projectId: globalId.decode(id, "project"),
    name: name.trim(),
  }),
  check: ({ params }) => params.name.length > 0,
  guards: [
    ({ ctx, params }) => {
      if (!ctx.editableProjectIds.includes(params.projectId)) {
        throw new GraphQLError("You need permission to edit this project", {
          extensions: { code: errorCode.PROJECT_EDIT_DENIED, projectId: params.projectId },
        });
      }
      return true;
    },
  ],
  resolve: async ({ params }) => {
    await projects.rename(params.projectId, params.name);
    return params.name;
  },
});
```

A whitespace-only name makes `check` return `false`, producing `BAD_USER_INPUT`. When permission is missing, the guard's message and `extensions` propagate into GraphQL `errors`. The client can read `PROJECT_EDIT_DENIED` from `errors[0].extensions.code`. A throwing sync or async guard skips subsequent guards and the write. A guard returning `false` produces `FORBIDDEN`.

`check` accepts a function or array and `guards` takes an array. Each function is awaited in registration order and all must return `true`. Share a permission rule across operations with `guards: [canEditProject]`.

To return input error details, throw from `check`, for example `throw new GraphQLError("Project name is too long", { extensions: { code: errorCode.NAME_TOO_LONG } })`. Import `GraphQLError` from `graphql`.

## GraphQL error codes

Clients can inspect each entry in the GraphQL response's `errors` array and branch on `extensions.code`.

Import `errorCode` and its string literal value type `ErrorCode` from `@kataori/entity`. Browser code that needs only these constants can use the dependency-free entry point below.

```ts
import { errorCode } from "@kataori/entity/errorCode";

if (result.errors?.some(error => error.extensions?.code === errorCode.FORBIDDEN)) {
  showPermissionDenied();
}
```

The runner's `EntityNotFoundError` carries `errorCode.ENTITY_NOT_FOUND` in its own `code` property. For playground-specific codes such as `errorCode.VERSION_CONFLICT`, import the application's `./project-error-code.js` instead.

| Code | Source | Condition | Client action |
| --- | --- | --- | --- |
| `BAD_USER_INPUT` | Entity default | A GraphQL operation check, column check, or entity write check returned something other than `true`. | Correct the input and resubmit. |
| `FORBIDDEN` | Entity default | A guard did not return `true`. The project example also uses this when membership is revoked during a subscription. | Stop the operation or subscription. |
| `VERSION_CONFLICT` | Playground `renameProject` | `expectedVersion` differs from the stored version. The edit was not saved. | Fetch the latest state, let the user review, and resubmit with the new version. |
| `NOTIFICATION_FAILED` | Playground `renameProject` | Direct delivery failed after commit. `extensions.committed` is `true` and `extensions.version` is the saved version. | The edit is saved. Fetch current state without resending the mutation. |
| `PROJECT_EDIT_DENIED` | Guard example in this README | The user lacks edit permission. `extensions.projectId` identifies the project. | Stop editing and show the required permission. |
| `NAME_TOO_LONG` | `check` example in this README | The project name exceeds the application's length limit. | Ask the user to shorten the name. |

When `decode`, `check`, or a guard throws `GraphQLError`, its own `extensions.code` is used. Provide a fallback client message for errors without a code.

## Prevent cross-tenant reads and writes

To let tenant editors read and update only their own projects, add `guards: [editor]` to both query and mutation. Add this scope to Project so `entityQueryOne` and `runner("Project").updateWhere(...)` both apply the tenant predicate.

```ts
const project = new EntityBuilder("Project", "access_projects", "id")
  .scope("tenant", parseContext, ({ ctx, field }) =>
    qe.eq(field("tenant_id"), qe.value(ctx.tenantId)),
  );
```

The server supplies `tenantId` and the tenant-specific role from the authenticated session. The client supplies the project ID. An editor using another tenant's ID receives `null` from both query and mutation and no row changes. The guard rejects users without edit permission with `FORBIDDEN`. [Runnable schema](../../examples/playground/project-access.ts)

In the multi-instance example, the mutation updates only the version read by the client, then notifies Redis after commit. With `delivery: "outbox"` in `createProjectEvents`, the same transaction records a pending notification and publishing retries resume after restart. Subscribers read current state after establishing their Redis subscription and resume from the latest version on reconnection. [Configuration, mutation, and browser examples](../../examples/playground/README.md#concurrent-editing-and-subscriptions-across-instances)

## GraphQL Subscription

Return an `AsyncIterable` from the `subscribe` callback of `app.subscription()`. Each event becomes the field result and is validated against its declared GraphQL type. This example adds per-project todo notifications to an app with an existing query. The application's `memberships.canRead(tenantId, userId, projectId)` queries current membership each time it runs.

```ts
import { errorCode } from "@kataori/entity";
import { createPubSub, mapAsyncIterator } from "graphql-yoga";

// Use a separate topic for each tenant and project pair.
const events = createPubSub<{ todoAdded: [string, string] }>();
app.subscription("todoAdded", {
  type: gql.type("ID"),
  args: { project: gql.type("ID") },
  decode: ({ project }) => ({ projectId: globalId.decode(project, "project") }),
  guards: [
    ({ ctx, params }) => memberships.canRead(ctx.tenantId, ctx.userId, params.projectId),
  ],
  subscribe: ({ ctx, params }) => mapAsyncIterator(
    events.subscribe("todoAdded", JSON.stringify([ctx.tenantId, params.projectId])),
    async (todoId) => {
      if (!(await memberships.canRead(ctx.tenantId, ctx.userId, params.projectId))) {
        throw new GraphQLError("Project membership was revoked", {
          extensions: { code: errorCode.FORBIDDEN },
        });
      }
      return todoId;
    },
  ),
});

// Notify after creation succeeds. If using a transaction, wait for it to commit.
events.publish("todoAdded", JSON.stringify([todo.tenantId, todo.projectId]), todo.id);
```

Use `subscription($project: ID!) { todoAdded(project: $project) }` and pass the project's public ID. A guard checks membership at subscription start and the database is checked again immediately before returning each event. Detecting revoked membership ends only that subscription. Other members continue receiving events. Rechecks occur when events arrive. [Real database test](../../examples/playground/project-access.ts)

The example PubSub delivers within one process. Use a shared broker across multiple instances. Pass the generated `schema` to a GraphQL server supporting SSE or WebSocket. In the playground, run `TodoAdded`, then `AddTodo` in another tab to try Yoga's SSE delivery.
