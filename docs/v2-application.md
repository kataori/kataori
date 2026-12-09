# Using Entity in an application

Define entities and connections once and share them between service-layer runners and GraphQL. Import the public API from `@kataori/entity`. Select an entity with `app.runner("User")` before calling a runner operation.

For a minimal setup, see the [AI implementation guide](ai-guide.md), which includes a table definition, an entity, and a service function.

`@kataori/entity` is a standalone package built on `@kataori/db`. Supply a `client`, a factory, or `withClient` for database operations. Schema construction alone requires no client.

Pass a `MysqlPoolClient` from `@kataori/db/mysql` or a `PostgresClient` from `@kataori/db/postgres` to `createKataori({ entities, client })`. The optional `./getDbClient.js` in this example is an application-provided factory. You can also pass the client directly.

## Run operations on an entity

```ts
const users = app.runner("User");
const target = users.select(["id", "name"]);
await app.run(ctx, async () => {
  await users.create({ data: { name: "Alice" } });
  const items = await users.fetch({ target });
  const total = await users.count();
  const exists = await users.exists();
});
```

Call `fetch`, `fetchOne`, `fetchOneOrThrow`, `findById`, `findByIdOrThrow`, `count`, `exists`, `create`, `update`, `updateOrThrow`, `updateWhere`, and `select` on the entity-specific runner. Omit `entity` from operation arguments. `count()` and `exists()` accept no arguments when an explicit context is unnecessary.

You can reuse entity runners. Each operation resolves the current context and transaction from AsyncLocalStorage (ALS) at execution time. `users.withClient(client)` overrides the connection for that entity, and `app.runner.withClient(client)("User")` selects an entity through a runner-wide override. Both return new runners.

Without GraphQL, import `createQueryRunner` from `@kataori/entity` and call `createQueryRunner(entities, { client, context: parseContext })`.

## Define columns and relations

```ts
import { createKataori, EntityBuilder, EntityNotFoundError, gql, type ConditionContext, type QueryWhere } from "@kataori/entity";
import { QExpr as qe } from "@kataori/db";
import { getDbClient } from "./getDbClient.js"; // Connection managed by the app.

const Post = new EntityBuilder("Post", "posts", "id")
  .contextColumn("tenant", "tenant_id", parseContext, ctx => ctx.tenantId)
  .softDelete()
  .addColumn("id", gql.type("ID"), Number)
  .addColumn("title", gql.type("String"), String)
  .build();

const User = new EntityBuilder("User", "users", "id")
  .write({
    create: (data: { name: string }) => {
      if (!data.name.trim()) throw new Error("name is required");
      return { display_name: data.name.trim() };
    },
    update: (data: { name?: string; deletedAt?: Date | null }) => {
      if (data.name !== undefined && !data.name.trim()) throw new Error("name is required");
      return {
        ...(data.name === undefined ? {} : { display_name: data.name.trim() }),
        ...(data.deletedAt === undefined ? {} : { deleted_at: data.deletedAt }),
      };
    },
  })
  .contextColumn("tenant", "tenant_id", parseContext, ctx => ctx.tenantId)
  .softDelete()
  .addColumn("id", gql.type("ID"), Number)
  .addColumn("name", gql.type("String"), String, "display_name")
  .addColumn("nickname", gql.type("String", false, true),
    value => value === null ? null : String(value))
  .addEntityField("posts", Post, {
    array: true,
    condition: (user, post) => qe.and(
      qe.eq(qe.field(user, "id"), qe.field(post, "user_id")),
      qe.eq(qe.field(user, "tenant_id"), qe.field(post, "tenant_id")),
    ),
  })
  .build();
```

`addColumn(name, type, parse, column = name)` converts one column using `parse`, validates the result against the GraphQL type, and carries the return type into the runner. Supply the fourth argument for a differently named physical column. For computations involving several columns or relations, use `addComputedField` or `addRelatedField`.

Conversion is explicit. `Int` requires a signed 32-bit integer and `Float` a finite value. Arrays validate each element and custom types also run their validator. The example assumes ordinary integer IDs. For large IDs and DECIMAL values, use a parser that preserves strings, bigints, or a custom representation to avoid losing precision with `Number`. Preserve nullable values by returning `null` explicitly. Parser exceptions propagate.

## Centralize context and connections

```ts
type Context = { tenantId: number };
function parseContext(value: unknown): Context {
  if (!value || typeof value !== "object" || !("tenantId" in value) ||
      typeof value.tenantId !== "number" || !Number.isSafeInteger(value.tenantId)) {
    throw new Error("tenantId is required");
  }
  return { tenantId: value.tenantId };
}
const byId = (id: number): QueryWhere<Context> =>
  ({ field }) => qe.eq(field("id"), qe.value(id));

const app = createKataori({
  entities: { User, Post },
  client: getDbClient,
  context: parseContext,
}).entityQueryOne("user", {
  entity: "User",
  args: { id: gql.type("Int") },
  query: ({ args }) => ({ where: byId(args.id) }),
});
const runner = app.runner;
export const { schema } = app.build();
```

A runner created with `createQueryRunner()` requires `ctx` when you configure a context type. With `app.runner`, you can omit `ctx` inside `app.run()` or a GraphQL operation. Invalid context fails before connection acquisition. The `.scope("tenant", parseContext, predicate)` registered on each entity adds the tenant predicate. Registering `context` alone adds no SQL condition. Scope parsers receive the runner-validated value and must accept that representation.

`where` accepts a SQL expression or `({ ctx, alias, field }) => expression`. `ctx` has the validated type and `field("id")` references a physical column on the current alias. Scopes are ANDed with each other and with `where`, including when `where` contains OR. Each scope uses its own entity's columns.

Related entity scopes apply in the JOIN's ON clause. Hidden to-one relations yield `null` and hidden to-many relations yield `[]`, preserving the parent. Scopes also apply to relation aggregates, paging, batch loading, and GraphQL. Scope exceptions and missing predicates fail before SQL execution.


## Look up rows by primary key

```ts
const User = new EntityBuilder("User", "users", "user_id")
  .addColumn("id", gql.type("Int"), Number, "user_id")
  .addColumn("name", gql.type("String"), String)
  .defaultSelection(["id", "name"])
  .build();

const app = createKataori({ entities: { User }, client: getDbClient, context: parseContext });
const users = app.runner("User");
await app.run(ctx, async () => {
  const user = await users.findById(1); // { id: number; name: string } | null
  const required = await users.findByIdOrThrow(1); // Throws EntityNotFoundError if the user is missing.
  const nameOnly = await users.findById(1, { target: ["name"] });
});
```

The third EntityBuilder argument defines the physical columns for primary-key predicates. The runner combines those predicates with scopes and soft-delete conditions. Hidden rows count as missing. Cached entity runners resolve context and transactions at execution time. Use `users.withClient(client)` for an explicit connection override.

Call `.defaultSelection(...)` after defining fields and relations. To include relations, pass an array to `fields` as shown below. The builder copies the default selection at definition time and preserves nested return types.

```ts
.defaultSelection([
  "id",
  "name",
  { name: "posts", fields: ["title", { name: "author", fields: ["name"] }] },
])
```

Register the related entities with the runner so it can type-check their field names. At call time, `target` replaces the default using the usual selection syntax, including `fields: () => [...]` for relations. Use `target` for dynamic selections. It is required when no default exists. Operations such as `fetch` do not use this default.

For composite primary keys, supply every physical column in an object, including any tenant component available in context.

```ts
// new EntityBuilder("Membership", "memberships", ["tenant_id", "user_id"])
await app.runner("Membership").findById(
  { tenant_id: tenantId, user_id: userId },
  { target: ["role"] },
);
```

Primary-key inputs inherit the `addColumn` parser return type with null excluded, matched by physical column name. Use the fourth argument to map differently named columns. `addField`, computed fields, and unexposed columns provide no inferred key type. Untyped columns accept SQL scalars. Read conversions have no automatic inverse.

Use `.primaryKey` for unexposed keys, distinct input and read types, or runtime validation of external input. Pass a column definition such as `primaryKey({ id: column.integer() })` when the DB type is known. With `{ column, parse }`, the argument type of `parse` determines the lookup input. In the function-only form below, the return type determines the key input type and its return value is used in SQL. Explicit definitions take precedence over subsequent `addColumn` calls.

```ts
new EntityBuilder("Record", "records", "record_id")
  .primaryKey({
    record_id: (value: unknown) => {
      if (typeof value !== "bigint") throw new TypeError("bigint required");
      return value;
    },
  })
  .addColumn("name", gql.type("String"), String)
  .defaultSelection(["name"])
  .build();
```

[Composite keys with different database and API types](../packages/entity/README.md#specify-database-primary-key-types-on-manual-entities)

Parsers run synchronously. The library preserves BIGINT and DECIMAL strings. Invalid keys, nulls, nonfinite numbers, and unsafe integer numbers fail before connection acquisition. Dates and Buffers are copied before asynchronous work. Application parsers control their own conversions. Type inference from `addColumn` alone cannot validate external values that bypass TypeScript.

Supported options are `target`, `ctx`, `alias`, `scopes`, and `lock`. Lookups accept no `where` or paging options. `scopes: false` and `{ disable: ["softDelete"] }` retain the key predicate. A standalone runner with a context type requires `ctx` even for the default selection.


## Create and update entities

Declare allowed writes with `.write({ create, update })` or `.write(parseContext, { create, update })`. The User example maps `data.name` to `display_name`. The runner infers input from the callback's first argument. The second argument is `{ ctx, alias, field }`. Omit the context parser when unnecessary. Callbacks can be asynchronous.

Validate inputs and return **values keyed by physical column name**. External input requires runtime checks in the callback or GraphQL decode/check hooks. Computed fields, relations, and custom GraphQL types have no automatic inverse. Calling `write` again replaces the entire definition. Omitting create or update disables that operation in TypeScript and at runtime.

`create` derives no values from ordinary scopes. In the example, `contextColumn` supplies `tenant_id` from context and prevents the update mapper from setting it. `update` applies scopes to the **row before modification**. Ordinary scopes do not validate the new values, so omit other immutable columns from update mappings. Setting `deleted_at` can soft-delete the row.

This example assumes `users.id` has a database default or automatic numbering. For application-assigned IDs, include `id` in the create input and mapped values.

```ts
await app.run(ctx, async () => {
  await app.transaction(async () => {
    const created = await app.runner("User").create({
       data: { name: "Alice" },
    });
    const updated = await app.runner("User").update({
       data: { id: 1, name: "Alice renamed" },
    });
    console.log(created.affectedRows, updated.affectedRows);

    await app.runner("User").update({
       data: { id: 1, deletedAt: new Date() },
    });
    await app.runner("User").update({
       data: { id: 1, deletedAt: null },
      scopes: { disable: ["softDelete"] }, // Keep the tenant filter.
    });
  });
});
```

`update` requires every primary-key column in `data` and builds its WHERE from those physical column names. For a composite key, for example, pass `data: { tenant_id: 7, id: 1, name: "Alice" }`. Types follow the same column definitions and primaryKey parsers as `findById`. Missing, null, or undefined keys fail before SQL. `where` is unavailable. The mapper receives the keys with `data`. Returning the same key omits it from SET, and changing it raises an error.

Use `updateWhere` for predicate-based or bulk updates, including when migrating from `update({ data, where })`. Both update methods use the same `.write({ update })` mapper.

```ts
await app.run(ctx, () => app.runner("User").updateWhere({
  data: { deletedAt: new Date() },
  where: ({ field }) => qe.eq(field("status"), qe.value("inactive")),
}));
```

`updateWhere` requires `where` and updates every matching row. Without relation writes, both update methods report zero matches through `affectedRows`. Disabling scopes applies only to that update. Create accepts neither where nor scopes. Writes follow normal context validation, ALS, transaction, and `withClient` precedence. Direct runner calls bypass GraphQL guards.

Mappers may return strings, finite numbers, bigints, booleans, null, valid Dates, and Buffers. DECIMAL can stay a string. Undefined, SQL expressions, arrays, and plain object values are rejected. Omit a key to skip its column or return null to store NULL. If the create mapping remains empty after entity defaults, the insert uses database defaults. An update still empty after timestamps and other settings raises an error. Use unqualified column names.

Ordinary writes return the client's `{ affectedRows, changedRows, insertId }`. Values follow driver semantics. PostgreSQL returns 0 for `insertId`. Use `relations` for nested writes. To expose a write through GraphQL, call it from `app.mutation()`. Generated entities require explicit write definitions.

### Lock order when updating multiple rows

When `getValues` needs stored values, `updateWhere` reads target rows in ascending primary-key order and holds locks until the transaction ends. A concurrent transaction that takes locks in reverse order through separate `update` calls or relation writes can deadlock.

When assigning different values to rows in the same table, process them in a consistent order across all callers. For example, sort updates to `User` by numeric primary key as follows.

```ts
const ordered = [...changes].sort((a, b) => a.id - b.id);
await app.run(ctx, () => app.transaction(async () => {
  for (const { id, name } of ordered) {
    await app.runner("User").update({ data: { id, name } });
  }
}));
```

Also use a consistent table order when writing to multiple tables. See [deadlocks during concurrent updates](../packages/entity/README.md#deadlocks-during-concurrent-updates) for database error codes and retry conditions.

### Return the updated entity or throw on a missing row

`updateOrThrow` raises `EntityNotFoundError` for missing or scoped-out targets. It locks the row and checks existence before writing, so assigning the current value succeeds even if `changedRows` is zero. Without `returning`, the result is a `CommandResponse`.

Pass `returning` to `update` or `updateOrThrow` to fetch the updated entity. It uses the same selection format as `fetch`, including relations and computed fields. The selection determines the result type.

```ts
await app.run(ctx, async () => {
  const users = app.runner("User");
  const user = await users.updateOrThrow({
    data: { id: 1, name: "Alice renamed" },
    returning: ["id", "name"],
  });
  console.log(user.name); // user is guaranteed to exist here.

  const optional = await users.update({
    data: { id: 999, name: "Missing" },
    returning: ["name"],
  }); // { name: string } | null
});
```

`update({ returning })` returns null without writing when the original target is missing. With `relations`, a missing row raises an error as for other nested writes. `updateOrThrow({ returning })` returns the selection or throws. `returning: []` returns an empty object. `updateWhere` and `create` do not accept `returning`.

The existence check, update, and readback share one transaction. The runner reuses a managed transaction or `app.transaction`, otherwise it starts one. Supply a client supporting `withTransaction` or a managed executor. Explicit client overrides apply.

Readback applies the same scopes. If the update moves the row outside its scope or a return decoder or resolver fails, the transaction rolls back. To return a soft-deleted row, explicitly set `scopes: { disable: ["softDelete"] }`. Without returning, `updateOrThrow` skips readback and can perform an ordinary soft delete. Nested writes also verify visibility after saving.


## Configure tenant columns and timestamps

`contextColumn` combines a named scope with a value supplied on create. `timestamps` manages creation and update times. Add the underlying columns in your migration and expose read fields as needed.

```ts
const Item = new EntityBuilder("Item", "items", "id")
  .contextColumn("tenant", "tenant_id", parseContext, ctx => ctx.tenantId)
  .timestamps() // created_at / updated_at
  .write({
    create: (data: { id: number; title: string }) => ({ id: data.id, title: data.title }),
    update: (data: { title?: string }) => data,
  })
  .addColumn("id", gql.type("Int"), Number)
  .addColumn("title", gql.type("String"), String)
  .defaultSelection(["id", "title"])
  .build();
```

| Operation | contextColumn | timestamps |
| --- | --- | --- |
| fetch/findById/count/exists | Named scope limits rows | No change |
| create | Supplies context value and rejects a conflicting mapper value | Sets both timestamps to the same time |
| update | Scopes target rows and rejects mapper assignments to this column | Sets update time and preserves creation time |
| Related create/update | Applies the target entity's settings | Applies the target entity's settings |
| Child-owned connect | Rejects reassignment that would change an existing context column | Sets the connected row's update time |

In `contextColumn(name, column, parseContext, value)`, `name` identifies the scope and `column` is an unqualified database column. Register multiple context columns as needed. Return a string, number, bigint, or boolean synchronously. Null, undefined, nonfinite numbers, and unsafe integer numbers are rejected. DECIMAL may stay a string. A create mapper may supply an identical value. An update mapper must omit the column even if the value matches.

Configure names and the clock with `timestamps({ createdAt: "created_on", updatedAt: "modified_on", now: () => new Date() })`. Set either column to `false` to disable it. Duplicate managed columns, mapper assignments to managed timestamps, and timestamp columns used as foreign-key destinations are rejected. The application clock runs once per row write and supplies both create timestamps. An update mapper accepting `data: {}` can perform a timestamp-only update.

`scopes: false` or `{ disable: ["tenant"] }` removes query predicates while retaining context-column protections and timestamp management. Explicitly updating another tenant's row preserves its tenant ID. Child-owned connect applies these rules even though it bypasses the target update mapper. Standalone and nested writes use normal transaction and client selection. Raw SQL bypasses these settings.

## Create and update related entities together

Set `write` on `addEntityField` or the options form of `addRelation` to enable writes via `relations`. Specify the stored column mapping explicitly. The read JOIN expression does not determine it.

- `owner: "parent"` denotes a to-one relation where the parent holds the foreign key, such as Post.user_id → User.id.
- `owner: "child"` denotes a to-one or to-many relation where the child holds the foreign key, such as User.id → Post.user_id.
- The keys of `columns` are **parent database column names** and the values are **child database column names**. Include every primary-key column on the referenced side, including composite keys.

This standalone example assumes users and posts with auto-generated integer IDs. Define tables, primary keys, and foreign keys in the migration.

```ts
const User = new EntityBuilder("User", "users", "id")
  .write({
    create: (data: { name: string }) => ({
      display_name: data.name,
    }),
    update: (data: { name: string }) => ({ display_name: data.name }),
  })
  .contextColumn("tenant", "tenant_id", parseContext, ctx => ctx.tenantId)
  .addColumn("id", gql.type("Int"), Number)
  .addEntityField("posts", "Post", {
    array: true,
    condition: (user, post) =>
      qe.eq(qe.field(user, "id"), qe.field(post, "user_id")),
    write: { owner: "child", columns: { id: "user_id" } },
  })
  .build();

const Post = new EntityBuilder("Post", "posts", "id")
  .write({
    create: (data: { title: string }) => ({
      title: data.title,
    }),
    update: (data: { title?: string }) => data,
  })
  .contextColumn("tenant", "tenant_id", parseContext, ctx => ctx.tenantId)
  .addColumn("id", gql.type("Int"), Number)
  .addEntityField("author", User, {
    condition: (post, user) =>
      qe.eq(qe.field(post, "user_id"), qe.field(user, "id")),
    write: { owner: "parent", columns: { user_id: "id" } },
  })
  .build();

const nestedApp = createKataori({ entities: { User, Post }, context: parseContext, client: getDbClient });
await nestedApp.run(ctx, async () => {
  // Create an author and store its ID in Post.user_id.
  await nestedApp.runner("Post").create({
     data: { title: "First post" },
    relations: { author: { create: { data: { name: "Alice" } } } },
  });

  // Link an existing author. The scoped where clause must match one row.
  await nestedApp.runner("Post").create({
     data: { title: "Another post" },
    relations: { author: { connect: { where: byId(1) } } },
  });

  // Update only the author already linked to this post.
  await nestedApp.runner("Post").update({
     data: { id: 1, title: "Renamed" },
    relations: { author: { update: { data: { name: "Alice updated" } } } },
  });

  // For a to-many relation, pass an array of operations. A child create can include its own relations.
  await nestedApp.runner("User").create({
     data: { name: "Bob" },
    relations: { posts: [
      { create: { data: { title: "Bob's first post" } } },
      { create: { data: { title: "Bob's second post" } } },
    ] },
  });
  await nestedApp.runner("User").update({
     data: { id: 2, name: "Bob updated" },
    relations: { posts: [
      { update: { where: byId(3), data: { title: "Updated child" } } },
    ] },
  });
});
```

The numeric IDs are examples. Supply IDs from your application. Writes support MySQL auto-increment, PostgreSQL RETURNING, and explicit composite keys. On MySQL, supply keys explicitly except for a single auto-increment integer. Failure to obtain a key rolls back partial inserts.

Parent `update` (by key) and `updateWhere` (by condition) both accept `relations`. A nested `update` is scoped to the parent-child relation and follows the `where` rules below.

A to-one relation takes one operation and a to-many relation takes an array. Each operation specifies one of `create`, `connect`, or `update`. Child write inputs type `data`, and the child's relations type nested `relations`. For aliased `addRelation` entries, use the registered relation name. Only write-enabled relations are available. Define a reusable type with `NestedWrites<typeof entities, "Post", Context>`.

A nested update combines caller `where`, parent-child key mapping, registered JOIN conditions, and entity scopes. It cannot update another parent's child. To-many updates require `where`. To-one updates may supply it. In a nested write, parent updates, connects, and child updates must each match **exactly one row**. Zero raises `EntityNotFoundError` and multiple rows raise an error. Target rows are locked inside the transaction.

`connect` finds an existing row within scope and sets the permitted foreign key directly. It bypasses create/update mappers on the target. For child-owned relations it can move the child to another parent. A to-one relation cannot retain multiple children. After linking, the runner checks both key mapping and JOIN predicates even when scopes are disabled. GraphQL guards do not run for direct runner calls.

Parent and child mappers convert input to physical columns. Automatically assigned foreign keys can be optional in application input. A mapper returning a conflicting value raises an error. Nested writes reject primary-key changes and verify post-write visibility under active scopes. Use `scopes: { disable: ["softDelete"] }` to update a soft-deleted relation. This applies to the parent and every child.

Writes with `relations` start a transaction or reuse a managed transaction from `app.transaction()` or `runner.withClient(tx)`. They never nest transactions. A client lacking transaction support or a managed executor fails before SQL. An explicitly supplied different client takes precedence and uses an independent transaction outside the outer rollback.

Mapper, SQL, or relation validation failures roll back all parent and child writes. Catching the error inside an existing managed transaction still prevents commit. Await every operation. Keep mappers limited to validation and conversion, without side effects such as writes through another client.

The result is the **parent's CommandResponse**. Child counts are excluded. In a relation-only update with an empty parent mapping, parent `affectedRows` is zero even if children change. Without nesting, predicate-based updates can affect multiple rows and reject an empty mapping.

Cyclic input and nesting beyond 32 levels are rejected. Entity definitions may reference each other. Automatic many-to-many junction writes, disconnect/delete/upsert, and foreign keys to arbitrary unique columns are unsupported. Model the junction table as an entity to write it explicitly. GraphQL mutations and input types require explicit definitions.

## Share selections and fetch a single row

```ts
export const userDetails = runner("User").select([
  "id", "name", "nickname",
  { name: "posts", fields: () => ["id", "title"] },
]);

export async function findUser(id: number, ctx: Context) {
  return runner("User").fetchOne({
     target: userDetails, ctx, where: byId(id),
  });
}

export async function requireUser(id: number, ctx: Context) {
  return runner("User").fetchOneOrThrow({
     target: userDetails, ctx, where: byId(id),
  });
}
```

`select(entity, target)` preserves nested literal selection types without a database connection. Reuse the selection for lists and single rows without repeating `as const`. Shared selections are neither copied nor frozen at runtime, so treat them as immutable. Result types contain only selected fields. Dynamic selection arrays yield optional fields.

| API | Match | No match |
| --- | --- | --- |
| `fetch` | Array of selected objects | `[]` |
| `fetchOne` | Selected object | `null` |
| `fetchOneOrThrow` | Selected object | `EntityNotFoundError` |

Single-row lookup fetches the first parent with its complete child collections. It accepts `where`, `sort`, `offset`, and `lock`, with `limit` fixed at one. Multiple matches do not raise a uniqueness error. Filter by ID or specify `sort` when order matters. Parent pagination with relations and `GROUP BY` / `HAVING` is unsupported.

```ts
try {
  const user = await requireUser(id, ctx);
  // The editor offers completions for user.name and the title of each post in user.posts.
} catch (error) {
  if (error instanceof EntityNotFoundError) {
    // The app can return HTTP 404 for this error (code: "ENTITY_NOT_FOUND", entity: "User").
  } else {
    throw error; // Propagate database and conversion errors.
  }
}
```

## Count rows and check existence

```ts
const filter = {
  ctx,
  where: ({ field }: ConditionContext<Context>) =>
    qe.startsWith(field("display_name"), "Ali"),
};
const totalCount = await runner("User").count(filter); // Returns a number, or 0 if nothing matches.
const exists = await runner("User").exists(filter);   // Returns a boolean, or false if nothing matches.
const items = await runner("User").fetch({
  ...filter,
  target: userDetails,
  sort: [qe.sort(qe.field("t0", "id"), "ASC")],
  limit: 20,
  offset: 0,
});
```

Import `ConditionContext` from `@kataori/entity`. For a shared options object, use `EntityFilterArgs<typeof entities, "User", Context>`.

`count` counts matching root rows with `COUNT(*)`. `exists` uses `SELECT 1 ... LIMIT 1`. Both skip field parsing, computed fields, and relation loading and need no `target`. Pass `ctx`, `alias`, `where`, and `scopes`. Use root table columns in `where`. Relation JOINs, paging, `GROUP BY`, and `HAVING` are unavailable.

Both apply the same context validation, tenant predicates, and soft-delete rules as fetch. Use `scopes: { disable: ["softDelete"] }` or `scopes: false` as needed. Counts returned as strings or bigints are converted to safe integer numbers. Invalid results and counts above `Number.MAX_SAFE_INTEGER` throw. Database errors propagate.

You can also use `withClient(tx).count(...)` and `.exists(...)`. Counts and lists run separate statements. Use a transaction with appropriate isolation when both must see the same state during concurrent updates. If checking for duplicates with `exists`, enforce uniqueness in the database to prevent races.

To expose these operations through GraphQL, register a regular query.

```ts
app.query("userCount", {
  type: gql.type("Int"), // GraphQL Int is 32-bit. Choose a type that covers the expected count.
  guards: [canManage],
  resolve: ({ runner, ctx }) => runner("User").count({ ctx }),
});
```

## Use a runner inside a transaction

```ts
export async function renameUser(id: number, name: string, ctx: Context) {
  const db = await getDbClient();
  return db.withTransaction(async tx => {
    await tx.command`UPDATE users SET display_name = ${name}
      WHERE id = ${id} AND tenant_id = ${ctx.tenantId}`;
    return runner.withClient(tx)("User").fetchOneOrThrow({
       target: userDetails, ctx, where: byId(id),
    });
  });
}
```

`withClient(clientOrFactory)` returns a new runner with the same entities, context validation, and batch settings. It accepts sync or async connection factories. The connection owner handles transaction start, commit, rollback, and release. Here `withTransaction` owns the transaction. Use its runner only inside the callback.

## Share context and transactions between services

`app.run(ctx, callback)` validates context and propagates it through asynchronous work using per-app AsyncLocalStorage. Reads, count, and exists on `app.runner` may omit `ctx`. Access the typed context through `app.getContext()`.

```ts
async function renameCurrentUser(id: number, name: string) {
  const { tenantId } = app.getContext();
  await app.db.command`UPDATE users SET display_name = ${name}
    WHERE id = ${id} AND tenant_id = ${tenantId} AND deleted_at IS NULL`;
  return app.runner("User").fetchOneOrThrow({
     target: userDetails, where: byId(id),
  });
}

await app.run(ctx, async () => {
  await app.transaction(async () => {
    await renameCurrentUser(1, "Alice");
    await renameCurrentUser(2, "Bob");
    // Both services read and write in the same transaction.
  });
});
```

`app.db.query` and `app.db.command` are SQL tags using the active connection. Values are escaped. Supply predicates such as tenant filters explicitly for raw SQL. `app.getClient()` returns the current `SQLExecutor`.

`app.transaction(callback, options?)` uses the selected connection's `withTransaction` to manage commit and rollback. The callback may take `tx` for SQL operations. Options include `connection: "discard"`. Unsupported clients raise an error. Successful completion commits. Exceptions, SQL failures, or returning with unfinished work roll back. Await every runner and SQL operation inside the callback.

Nested transactions raise an error, including inside a nested `app.run()` or with another client. Sibling transactions started concurrently from one `app.run()` are independent. A child `app.run()` inherits the parent transaction and restores the parent context on exit.

Connection precedence is **explicit override → active transaction → client supplied to the app**. Database operations require one of these connections.

```ts
await app.run(ctx, async () => {
  await app.transaction(async () => {
    await app.runner("User").count({ }); // Uses the current transaction.
    await app.runner.withClient(reportingClient)("User").count({ });
    // Only this call uses reportingClient outside the current transaction.
    const explicit = await app.getClient(reportingClient);
  });

  // Choose the connection for a new transaction.
  await app.transaction(async () => {
    await app.runner("User").exists({ });
  }, { client: reportingClient });
});
```

Overrides accept asynchronous client factories. `withClient` returns a new runner and leaves the original runner and transaction intact. Calling a separate `getDbClient()` or a saved base client directly bypasses ALS. Use `app.db`, `app.getClient()`, or `app.runner` to share the active connection.

Outside ALS, runner calls omitting `ctx` and calls to `getContext`, `getClient`, `db`, or `transaction` fail. A runner may receive an explicit `ctx` outside ALS, overriding context for just that call. TypeScript cannot enforce runtime scope, so wrap service entry points in `app.run()`. Delayed work inheriting an expired scope fails even with an explicit client. Start a fresh `app.run()` from an independent entry point for background work.

GraphQL automatically places each operation's decode, check, guards, and resolver inside the context scope. Services called by resolvers may also omit context arguments.

```ts
app.mutation("rename", {
  type: gql.type("String"),
  args: { id: gql.type("Int"), name: gql.type("String") },
  guards: [canManage],
  resolve: ({ args }) => app.transaction(async () => {
    const user = await renameCurrentUser(args.id, args.name);
    return user.name;
  }),
});
```

Transactions cover their callbacks only. Subsequent GraphQL output validation or serialization failures cannot roll back a completed transaction. GraphQL execution returns failures in `errors`. When wrapping the entire execution in a transaction, inspect `errors` and throw inside the callback.

## Soft deletion and restoration

`.softDelete()` adds the required scope `deleted_at IS NULL`. Use `.softDelete("removed_at")` for a different column. Create a nullable timestamp column in your migration. Exposing it as a GraphQL field is optional. Your application manages setting the deletion time and cascading to related rows.

```ts
export async function deletePost(id: number, ctx: Context) {
  const db = await getDbClient();
  return db.withTransaction(async tx => {
    await tx.command`UPDATE posts SET deleted_at = CURRENT_TIMESTAMP
      WHERE id = ${id} AND tenant_id = ${ctx.tenantId} AND deleted_at IS NULL`;
    return runner.withClient(tx)("Post").fetchOne({
       target: ["id"], ctx, where: byId(id),
    }); // Returns null. User.posts and its count also exclude the deleted post.
  });
}
// To restore an authorized post, set deleted_at to NULL with the same tenant filter.
```

Scopes apply to runner reads and updates. Raw SQL requires explicit predicates, including the tenant condition in the `tx.command` example. With a write definition, `runner(entity).update` can implement deletion and restoration.

## Disable selected scopes

```ts
// Name the scope on the entity. For a fixed condition, use scope("published", predicate).
const Post = new EntityBuilder("Post", "posts", "id")
  .contextColumn("tenant", "tenant_id", parseContext, ctx => ctx.tenantId)
  .softDelete() // Registers the scope as "softDelete".
  .addColumn("id", gql.type("Int"), Number)
  .build();

const includingDeleted = await runner("Post").fetch({
   target: ["id"], ctx,
  scopes: { disable: ["softDelete"] },
}); // Include deleted rows while keeping the tenant filter.
```

Pass the names to disable in an array. `["tenant", "softDelete"]` disables both at the root and on related entities at every depth, including relation counts. The scope name stays `softDelete` even with `.softDelete("removed_at")`.

Unnamed `scope(predicate)` and `scope(parser, predicate)` remain active during selective disabling. Only `scopes: false` disables them. Empty or duplicate names on the same entity fail during registration. Different entities may reuse names. Unknown names have no effect and an empty array behaves like an ordinary read.

Selective disabling works with `fetchOne`, `fetchOneOrThrow`, `withClient(tx)`, and the server-side GraphQL `query` option. It affects only the current read. Caller predicates, joins, and runner context validation still apply.

## Disable all scopes for a fetch

```ts
const all = await runner("User").fetch({
   target: userDetails, ctx,
  scopes: false,
});

const deleted = await runner("Post").fetchOne({
   target: ["id", "title"], ctx,
  scopes: false,
  where: ({ field }) => qe.isNotNull(field("deleted_at")),
});
```

`scopes: false` disables all entity scopes in that read, including tenant and soft-delete predicates, nested relations, and relation counts. `where`, join conditions, and runner context validation still apply. Supply an explicit tenant condition in `where` to restrict the query to one tenant.

This option also works with `fetchOne`, `fetchOneOrThrow`, and `withClient(tx)`. Omit it or use `scopes: true` for ordinary reads. Other concurrent and subsequent calls are independent. Disabled scopes skip their own parsers and callbacks.

For GraphQL, set `query: () => ({ scopes: false })` on the server-side `entityQuery` or `entityQueryOne`. This option is not automatically exposed as a GraphQL argument.

## Single-entity GraphQL queries

The `entityQueryOne` above generates `user(id: Int!): User`.

```graphql
query UserDetail($id: Int!) {
  user(id: $id) { id name posts { title } }
}
```

The runner receives selected fields, aliases, fragments, and directives. A missing row returns `null`. Query arguments and context go through normal validation. Use `entityQuery` for lists or a `query` resolver for custom behavior such as requiring a match. Call `build()` after registering the queries.

## Register argument decoding, validation, and permission checks

The same options apply to query, mutation, entityQuery, and entityQueryOne.

```ts
import type { OperationGuard } from "@kataori/entity";

// A guard that only uses context can omit the Params type.
const canManage: OperationGuard<Context> = ({ ctx }) =>
  ctx.tenantId === 1; // In an app, check the user's permissions here.

// Combine this with a guard that uses both ctx and the decoded params.
const canEditUser: OperationGuard<Context, { id: number }> = ({ ctx, params }) =>
  app.runner("User").exists({
    ctx,
    where: byId(params.id),
  });
const editGuards = [canManage, canEditUser] as const;

app.mutation("renameUser", {
  type: gql.type("Boolean"),
  args: { id: gql.type("ID"), name: gql.type("String") },
  decode: ({ id, name }) => ({ id: Number(id), name: name.trim() }),
  check: [
    ({ params }) => Number.isSafeInteger(params.id) && params.id > 0,
    ({ params }) => params.name.length > 0 && params.name.length <= 100,
  ],
  guards: editGuards,
  resolve: async ({ params, ctx }) => {
    const db = await getDbClient();
    const result = await db.command`UPDATE users SET display_name = ${params.name}
      WHERE id = ${params.id} AND tenant_id = ${ctx.tenantId} AND deleted_at IS NULL`;
    return result.affectedRows > 0;
  },
});

app.entityQueryOne("checkedUser", {
  entity: "User",
  args: { id: gql.type("ID") },
  decode: ({ id }) => ({ id: Number(id) }),
  check: ({ params }) => Number.isSafeInteger(params.id) && params.id > 0,
  guards: [canManage],
  query: ({ params }) => ({ where: byId(params.id) }),
});
// Call app.build() after adding the operations.
```

`args` contains GraphQL-validated arguments and `params` contains the result of decode. In the example `params.id` is a number and `params.name` a string, with types shared by the checker and resolver. Without `decode`, `params` defaults to `args`. Resolvers can still use `args` directly.

Execution order is **context validation → custom GraphQL argument type validation → decode → check → guards → resolver → result validation**. GraphQL argument coercion also precedes decode. Decode can call an existing parser or schema validator. Decode and checkers can be asynchronous.

`check` accepts a function or an array and `guards` takes an array. Each guard receives `{ ctx, params }`. Hooks are awaited in registration order and must explicitly return `true` to continue. A false or missing return stops execution with `extensions.code: "BAD_USER_INPUT"` for check or `"FORBIDDEN"` for guards. Subsequent hooks and the resolver are skipped. Checker side effects have no automatic rollback, so use checkers for validation and reads.

Input checkers receive `{ args, params, ctx, runner, info }`. To read the database in a guard, capture a runner in a closure as above. Throw `GraphQLError` for a custom message or code. Exceptions from decode, check, and guards propagate unchanged. Hooks are optional. Checker arrays are copied on registration.

Use `guards` to decide who may run an operation. Compose reusable authentication, ownership, tenant, or feature checks. Guards run before execution and have no `next()` callback or result replacement.

GraphQL operations invoke guards. Direct runner calls bypass them. Entity scopes independently apply SQL predicates to reads and `runner(entity).update`.

## Try the API and verify behavior

Use `yarn playground` to exercise the API against a real database. [run.ts](../examples/playground/run.ts) covers reusable selections, list and single reads, missing rows, transactions and rollback, tenant switching, soft deletion and restoration, relation counts, and a single-entity GraphQL query. Type checking runs on save. [Playground instructions](../examples/playground/README.md)

Coverage includes unit tests, positive and negative type tests, complete child collections, missing rows and transactions on MySQL and PostgreSQL, and published ESM/CJS entry points and generated helpers. Configure database connections and authorization policy in your application.
