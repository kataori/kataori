# Kataori implementation guide for developers and AI assistants

This guide covers applications built with `@kataori/entity`. Express SQL predicates with `QExpr` (also exported as `qe`) from `@kataori/db`. See the [0.1.0 release notes](releases/0.1.0.md) for installation and adoption in existing apps.

Install `@kataori/entity`, `@kataori/db`, `graphql`, and the database driver. Inject the connection explicitly.

## Start with a database schema

Define physical tables with `table` and `column` from `@kataori/db/schema`. Derive public models with `entityFromTable(name, table, columns)` from `@kataori/entity`. Multiple entities can inherit primary keys, column types, and decoders from one table. BIGINT and DECIMAL use strings. Add computed fields, scopes, permissions, and writes to the entity.

Call `generateMigration({ dialect, tables, previous })` with all managed tables and the previous snapshot. Install `@kataori/cli` to run the command line. Configure `defineMigrationConfig({ dialect, tables, outDir })` for CLI commands `init`, `generate <name>`, and `check`. The CLI manages generated history relative to the config file. Set `connect` to return a new `PostgresClient` or `MysqlClient`, apply pending SQL with `kataori migrate`, and inspect `status`. The CLI tracks checksums and takes a database lock. After a failure, repair the database before using `resolve <name> --applied` or `--rolled-back` to reconcile the ledger without executing SQL. `kataori build --out migration.cjs` bundles history, config, and driver. Deploy with `node migration.cjs migrate` and supply environment variables at runtime. [Declarative migrations](declarative-migrations.md)

Declare database foreign keys in `table().foreignKeys`, for example `{ posts_author: { columns: ["authorId"], references: { table: "users", columns: ["id"] }, onDelete: "CASCADE" } }`. Include the referenced table, reference a primary or unique key, and match SQL types. Generation handles composite, self-referencing, and cyclic keys, changes, and removals. `SET NULL` requires all referencing columns to be nullable. Entity relations are separate. Database cascades bypass entity scopes and permissions. [Foreign keys](../packages/migration/README.md#foreign-keys)

Use `column.uuidv7()` or `uuidv4()` for generated keys and `column.uuid()` for references. Expose `user:<uuid>` with `.globalId("id", UserID)`. Using `UserID = gql.globalId("User", "user")` for inputs validates the prefix and passes the raw UUID to the resolver. Runners use raw UUIDs. [UUIDs and global IDs](uuid-global-ids.md)

## A minimal entity, app, and service

Inject an application-managed database client. Create the following table through a migration. Defining an entity does not create or change tables. This app supplies its own integer IDs.

```sql
CREATE TABLE tasks (
  id INT PRIMARY KEY,
  tenant_id INT NOT NULL,
  title TEXT NOT NULL,
  deleted_at TIMESTAMP NULL,
  created_at TIMESTAMP NULL,
  updated_at TIMESTAMP NULL
);
```

```ts
import { QExpr as qe } from "@kataori/db";
import { createKataori, EntityBuilder, gql, type ClientSource } from "@kataori/entity";

export function parseContext(value: unknown) {
  if (!value || typeof value !== "object" || !("tenantId" in value) ||
      typeof value.tenantId !== "number" || !Number.isSafeInteger(value.tenantId)) {
    throw new Error("tenantId is required");
  }
  return { tenantId: value.tenantId };
}

function title(value: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error("title is required");
  return value.trim();
}

export const Task = new EntityBuilder("Task", "tasks", "id")
  // Set up a named query filter and populate tenant_id on create.
  .contextColumn("tenant", "tenant_id", parseContext, ctx => ctx.tenantId)
  .timestamps()
  .softDelete()
  .write({
    create: (data: { id: number; title: string }) => {
      if (!Number.isSafeInteger(data.id)) throw new Error("invalid id");
      return { id: data.id, title: title(data.title) };
    },
    update: (data: { title?: string; deletedAt?: Date | null }) => ({
      ...(data.title === undefined ? {} : { title: title(data.title) }),
      ...(data.deletedAt === undefined ? {} : { deleted_at: data.deletedAt }),
    }),
  })
  .addColumn("id", gql.type("Int"), Number)
  .addColumn("title", gql.type("String"), String)
  .defaultSelection(["id", "title"])
  .build();

// Import getDbClient from the app to reuse its connection settings.
// import { getDbClient } from "./getDbClient.js";
// const app = createKataori({ entities: { Task }, client: getDbClient, context: parseContext });
export function createTaskApp(client: ClientSource) {
  return createKataori({ entities: { Task }, client, context: parseContext });
}

export async function taskExample(app: ReturnType<typeof createTaskApp>) {
  // Read tenantId from the authenticated request.
  return app.run({ tenantId: 1 }, async () => {
    const tasks = app.runner("Task");
    await tasks.create({ data: { id: 1, title: "First task" } });
    return tasks.updateOrThrow({
      data: { id: 1, title: "Renamed" },
      returning: ["id", "title"],
    }); // { id: number; title: string }
  });
}
```

Run `taskExample` once against an empty table. Mapper parameters determine input types. Validate the input and return the database columns the caller may change. `update` requires every database primary key column in `data`. Use `updateWhere({ data, where })` for conditional or bulk updates. By default these writes return a `CommandResponse` with the affected row count. `updateOrThrow` throws `EntityNotFoundError` for missing or invisible rows and succeeds for a same-value update. With `returning`, `update` and `updateOrThrow` return the selected fields after the write. The existence check, write, and read share one transaction. A failed read rolls back the write. `update({ returning })` returns null if no row matches.

## Put shared behavior on the entity

| Setting | Behavior | What callers can omit |
| --- | --- | --- |
| `contextColumn("tenant", "tenant_id", parseContext, ctx => ctx.tenantId)` | Named scope, automatic insert value, immutable column | Tenant predicates and assignments in create mappers |
| `timestamps()` | Sets creation and update times | Timestamp assignments in each mapper |
| `softDelete("deleted_at")` | Excludes rows with a non-NULL deletion timestamp from reads and updates | Repeated soft-delete conditions |
| `defaultSelection(["id", "title"])` | Default fields for primary key lookups | `target` in `findById(id)` |
| `write({ create, update })` | Defines allowed inputs and writable columns | Per-call write SQL |
| `addEntityField(name, entity, options)` | Typed related field | Building JOINs and assembling related rows |

You can define multiple context columns. Return a string, number, bigint, or boolean synchronously. Null, undefined, nonfinite numbers, and unsafe integer numbers are rejected. If the create mapper supplies the column, its value must match. Update mappers cannot assign it, even to change a tenant ID.

Customize columns and clocks with `timestamps({ createdAt: "created_on", updatedAt: "modified_on", now: () => new Date() })`. Set either column to `false` to disable it. Leave managed timestamps out of mapper results. With timestamps enabled, an empty update mapper can update the timestamp alone. The app calls the clock for each related row.

## Use the runner

```ts
const tasks = app.runner("Task");
// Call these inside app.run(ctx, ...) or a GraphQL operation.
await tasks.findById(1);                       // Returns null if the task is missing.
await tasks.findByIdOrThrow(1);                // Throws EntityNotFoundError if the task is missing.
await tasks.findById(1, { target: ["title"] }); // Override the selected fields.
await tasks.fetch({ target: ["id", "title"], limit: 20,
  sort: [qe.sort(qe.field("t0", "id"), "ASC")] });
await tasks.count();
await tasks.exists({ where: ({ field }) => qe.eq(field("id"), qe.value(1)) });
```

- Get a runner with `createQueryRunner(entities, options)` or `createKataori(options).runner("User")`. Select an entity before calling `fetch`.
- `select([...])` builds a reusable field selection array.
- For a conditional update, `updateWhere` requires `where` and can update multiple rows. A plain update can report zero affected rows. A nested update requires exactly one matching root row.
- `findById` uses database primary key column names. Supply every part of a composite key, such as `{ tenant_id: 1, id: 2 }`. Context does not supply missing key parts.
- `findById` requires `target` unless the entity has a `defaultSelection`. Always pass `target` to `fetch`.

## Related entities and writes

```ts
// Add this field to the parent builder and register Post in the app's entities.
.addEntityField("posts", "Post", {
  array: true,
  condition: (user, post) => qe.eq(qe.field(user, "id"), qe.field(post, "user_id")),
  write: { owner: "child", columns: { id: "user_id" } },
})
.defaultSelection(["id", { name: "posts", fields: ["id", "title"] }])
```

`write.columns` maps **parent database column → child database column**. `owner` identifies the side storing the foreign key. Include all referenced primary key columns. Runtime targets use `{ name: "posts", fields: () => ["id", "title"] }`. Use a static array for `defaultSelection`.

Create nested rows with `relations: { posts: [{ create: { data: ... } }] }`, connect an existing row with `{ connect: { where: ... } }`, and update one with `{ update: { data: ..., where: ... } }`. Use an object for a to-one relation. Related entities apply their own context columns and timestamps in the same transaction. Child-owned connect updates the foreign key without calling the child update mapper, while honoring managed timestamps and context column immutability. [Related writes](v2-application.md)

## Context, transactions, and authorization

Share context with `app.run(ctx, callback)` and a connection with `app.transaction(callback)` inside it. Nested transactions are rejected. Await every operation. An explicit `tasks.withClient(client)` overrides the current transaction and runs that operation on a separate connection.

Soft-delete with `updateWhere({ data: { deletedAt: new Date() }, where })`. Restore with `deletedAt: null` and `scopes: { disable: ["softDelete"] }`. Use the same override to read deleted rows. `scopes: false` disables all scopes, including those on related entities. Context column assignments and timestamps still apply.

Authorize scope overrides in the application. GraphQL operations run `decode → check → guards → resolve`. Guards receive decoded parameters and context and must return true. Direct runner calls bypass GraphQL guards. Raw SQL such as `app.db.command` bypasses entity scopes, timestamps, and context assignments. [Register operations](v2-application.md)

## Types and numbers

Preserve inference with `const entities = { Task, Post }`. Widening it to `Record<string, Entity>` loses specific types. Keep BIGINT and DECIMAL precise with a string or bigint parser. Use `.primaryKey({ id: parser })` when the key input type differs from its read field. Define custom inputs, objects, and enums with `gql.defineType` and type guards. Define scalar conversions with `gql.defineScalar` and register them in the app's `types`. [Custom type examples](entity-builder.md#custom-types)

## Verify the implementation

1. Check that database columns, migrations, and write mappers agree.
2. Test normal requests, other tenants, deleted and missing rows, and invalid inputs.
3. Verify that a failure rolls back an entire nested write.
4. Build before checking public types. Run `yarn build`, `yarn test:unit`, and `yarn test:typecheck`. Use disposable databases for database integration tests.

- [Application guide](v2-application.md) for runners, async context, related writes, and GraphQL operations
- [EntityBuilder](entity-builder.md) for field and relation definitions
- [Playground](../examples/playground/README.md) to try changes in `entities.ts` and `run.ts`
