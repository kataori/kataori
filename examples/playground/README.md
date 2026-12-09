# TypeScript Playground

```sh
yarn playground
```

Saving a file runs **type checking → execution → result display**. Type errors show the file and line before connecting to the database. Fix the error and save to rerun.

| To change | Edit |
| --- | --- |
| Selected fields, filters, pagination | [run.ts](run.ts) |
| Entities, relations, computed fields, scopes, soft deletion | [entities.ts](entities.ts) |
| Context types and validation | [context.ts](context.ts) |
| Sample data and table structure | [seed.ts](seed.ts) |

Edit `run.ts` to try your own queries. The selected fields determine the result type.

```ts
import { qe, show, withPlayground } from "./playground.js";

await withPlayground(async (runner) => {
  const posts = await show("Posts and authors", () => runner("Post").fetch({
    ctx: { tenantId: 1 },
    target: ["title", { name: "author", fields: () => ["name"] }],
    alias: "p",
    where: ({ field }) => qe.eq(field("id"), qe.value(10)),
  }));
  // show prints the label, count, elapsed time, and result while preserving the return type.
  console.log(posts[0]?.author?.name);
});
```

- `yarn playground:run` type-checks and runs once.
- `yarn playground:sql` reruns on save and prints SQL.
- `yarn playground:typecheck` runs the type checker only.
- `yarn playground:graphql` starts a separate GraphQL UI example.

`yarn playground:uuid` runs without a database. It prints a generated UUID, the GraphQL `user:<uuid>` and `post:<uuid>` forms of the same UUID, and the decoded result. [Sample code](uuid-global-id.ts)

The regular `yarn playground` requires MySQL. Start it with `docker compose up -d db` if using Compose. Configure `DB_HOST`, `DB_PORT`, `DB_USER`, and `DB_PASSWORD`, or use `PLAYGROUND_DB_*` overrides. The defaults are `127.0.0.1:3308`, root, and an empty password. The playground does not automatically load `.env`.

Each run creates a dedicated database and drops it afterward, requiring CREATE/DROP DATABASE privileges. The application's `DATABASE` is untouched. To try writes, use the client passed to `withPlayground(async (runner, client) => { ... })`.

## Try the application APIs

The first example combines `count` with a paginated `fetch` to show rows and the total. Compare the normal count, the count with soft deletion disabled, and `exists` for a deleted user. The GraphQL guard also uses `runner("User").exists()` to check existence without fetching a full record.

Inside `app.run(ctx, ...)`, service functions read through ALS without passing `ctx`. Inside `app.transaction(...)`, `app.db.command` and `app.runner` share a transaction. Compare the original value read via an explicit `withClient(client)` override and the normal runner after rollback. The GraphQL mutation also uses a service-level transaction. Nested transactions raise an error.

`entities.ts` uses `addColumn` for ordinary columns. `run.ts` shares a `runner("User").select` selection across list and single reads, compares `fetchOne` and `fetchOneOrThrow` on missing rows, and shows changes visible through `withClient(tx)` followed by the original value after rollback. Finally it runs `entityQueryOne` on the same entity through GraphQL.

The [application integration guide](../../docs/v2-application.md) shows how a typed service layer, tenant predicates, transactions, and GraphQL work together.

With `ctx: { tenantId: 1 }`, the entity scope adds the tenant predicate with AND. Rows for another tenant and soft-deleted rows in `seed.ts` are excluded from ordinary reads, relations, and postCount. `run.ts` demonstrates tenant switching, soft deletion, and restoration within a transaction. Raw update SQL includes explicit tenant predicates. Runner `update` and `updateWhere` apply entity scopes automatically. Use `updateWhere({ data, where })` for predicate-based updates.

`run.ts` temporarily disables all scopes with `scopes: false` to fetch parents and relations across tenants, including deleted rows. The next ordinary fetch restores normal visibility. Caller predicates and runner context validation still apply.

`scopes: { disable: ["softDelete"] }` includes deleted data and relations while preserving tenant isolation. The tenant scope in `entities.ts` is named `tenant`. Multiple names can be specified. Unnamed scopes remain active during selective disabling.

The GraphQL example uses `decode` to convert IDs and trim names, `check` for input validation, and `guards` to restrict access to demo tenant 1. Compose shared `OperationGuard<Context, Params>` functions in an array. The mutation combines a tenant check with an async existence check based on context and the decoded ID. It demonstrates a successful `renameUser` and rejections for a blank name, tenant 2, and a missing user. Rejected mutations leave the stored value intact.

User in `entities.ts` defines `.write(parseContext, { create, update })`. Create takes `tenant_id` from context. Update accepts only a name change and requires the target ID in `data`. `run.ts` runs `runner(entity).create/update` in a transaction and rolls it back after the demo. GraphQL `renameUser` uses `runner(entity).updateOrThrow({ data: { id, name } })` with shared tenant and soft-delete conditions. Assigning the same name succeeds. A missing target raises an exception.

User.posts and Post.author define foreign-key mappings for writes. The transaction demo creates a User with a Post, updates its author from the Post, and connects another Post to an existing author. The Post update displays the result of `updateOrThrow({ returning: ["id", "title", { name: "author", fields: () => ["name"] }] })`. It rolls everything back afterward. TypeScript also checks child input inside `relations`.

`User` and `Post` define defaults with relations using `.defaultSelection`. `users.findById(1, { ctx })` uses those defaults and the next example overrides `target`. An ALS service can call `app.runner("User").findByIdOrThrow(1)` directly, sharing the active transaction connection.

## Share tenant and timestamp settings

User and Post in `entities.ts` use `contextColumn("tenant", "tenant_id", parseContext, ctx => ctx.tenantId)` and `timestamps()`. Write mappers handle business input while the entities supply `tenant_id` and timestamps. The transaction in `run.ts` shows nested creates and updates and the automatically stored columns. `seed.ts` includes the timestamp columns.

When requesting an AI-assisted implementation, supply the [AI implementation guide](../../docs/ai-guide.md) and the entity definition being edited. The guide covers minimal examples, type inference, disabling scopes, transactions, and relation writes.

## Develop the workspace packages

Entity lives in `packages/entity/src` and shared database code in `packages/db/src`. Run `yarn install` and `yarn build` to prepare the workspaces. Watch mode also monitors package sources. The playground imports `@kataori/entity` like a consumer application. Rebuild with `yarn build` after changing a package. Inject a client explicitly for database access.

## Generate migration SQL from a config file

Try the CLI without a database connection. Edit the tables in `migration.config.ts` and regenerate to save just the differences.

```sh
yarn build:migration
yarn kataori-migration generate init --config examples/playground/migration.config.ts
# Edit migration.config.ts before running this command.
yarn kataori-migration generate update_users --config examples/playground/migration.config.ts
yarn kataori-migration check --config examples/playground/migration.config.ts
```

Output goes to `build/playground-migrations/`. `check` exits with code 1 on ungenerated changes. `generate preview --dry-run` previews SQL without saving. These commands do not apply SQL to the database. In an application, track the output directory and commit the SQL and snapshot together.

## Project permissions and tenant boundaries

`projectAccessSchema(client)` in [project-access.ts](project-access.ts) defines reads and updates for tenant editors and subscriptions for project members. The server derives `{ tenantId, userId, role }` from an authenticated session and passes it as GraphQL context. A user whose membership is revoked during a subscription will not receive the next project name.

The [integration test](../../test/integration/shared/project-access-cases.ts) contains table definitions, fixtures, and the procedure for revoking membership after subscription. After building, start the databases with Compose and run the following command on the host to verify both databases using dedicated temporary databases.

```sh
TEST_DB_PORT=3308 TEST_PG_PORT=5433 \
  yarn tsx --test test/integration/mysql/v2-relations.integration.ts test/integration/postgres/v2-relations.integration.ts
```

### Concurrent editing and subscriptions across instances

Servers and browsers can import the same constants with `import { errorCode } from "./project-error-code.js"`. For example, detect an edit conflict with `error.extensions?.code === errorCode.VERSION_CONFLICT`. See the [GraphQL error code reference](../../packages/entity/README.md#graphql-error-codes) for handling each code.

At startup, configure each server process once with the same Redis endpoint and an environment-specific channel name. All instances must share the database. Subscription reads need a connection that sees committed updates. For a single local process, `projectAccessSchema(db)` uses in-process notifications.

```ts
import { createYoga } from "graphql-yoga";
import { projectAccessSchema } from "./project-access.js";
import { createProjectEvents } from "./project-events.js";

const events = createProjectEvents({
  url: process.env.REDIS_URL!,
  channel: "myapp:production:project-changes",
});
const yoga = createYoga({
  schema: projectAccessSchema(db, events),
  context: authenticateSession, // The app resolves tenantId, userId, and role.
});
// On shutdown, await events.close() before calling db.release().
```

For existing sample tables, apply `ALTER TABLE access_projects ADD COLUMN version INT NOT NULL DEFAULT 1`. During migration, update every writer to advance the version on each write. Clients send their last observed `version` as `expectedVersion`.

```graphql
mutation Rename($id: Int!, $name: String!, $expectedVersion: Int!) {
  renameProject(id: $id, name: $name, expectedVersion: $expectedVersion) {
    id name version
  }
}
```

When two edits target the same version, one succeeds and the other returns `VERSION_CONFLICT`. Display the latest name so the user can retry. Both a missing ID and an ID belonging to another tenant return `null`.

```ts
import { errorCode } from "./project-error-code.js";
import { projectStateReceiver, watchProject } from "./project-watch.js";

const receive = projectStateReceiver(projectId, renderProject);
const close = watchProject(new URL("/graphql", location.origin), projectId, receive, (message, errors) => {
  if (errors.some(error => error.extensions?.code === errorCode.FORBIDDEN)) {
    clearProjectView(); // Clear displayed data when the user loses project access.
  }
  showError(message);
});
// Pass successful query and mutation results for this project to receive(project) as well.
// Call close() when leaving the view or switching sessions.
```

`onError(message, errors)` receives a display message and the server's GraphQL errors. The subscription continues during automatic transport reconnection. An unrecoverable transport failure passes an empty error array.

`projectState` returns the current member-visible `{ id, name, version }` when subscribing. On each Redis change notification it rereads membership and state together from the database. Reconnection of browser SSE or server Redis also triggers a read. `receive` ignores duplicate or stale versions. Use `projectRenamed` when only names changed during a subscription are needed.

### Choose a Redis delivery guarantee

| `delivery` | Mutation success condition | Recovery from Redis failure or process exit |
| --- | --- | --- |
| `"direct"` (default) | Publish directly to Redis after DB commit | On publish failure, `NOTIFICATION_FAILED` includes `committed: true` and the stored version. If the process stops immediately after commit, subscribers read the latest state on the next notification or reconnection. |
| `"outbox"` | Commit the update and pending notification in the same DB transaction | A running worker retries until Redis accepts the publish at least once. If every server stops, restarting a worker on the same DB and channel resumes delivery. |

To enable guaranteed publishing, first create the [notification table and index](project-outbox.sql) in an application migration. Use InnoDB for the updated table and the outbox on MySQL. Give the schema and worker on each server the same writable database.

```ts
const redis = { url: process.env.REDIS_URL!, channel: "myapp:production:project-changes" };
const events = createProjectEvents(
  process.env.PROJECT_DELIVERY === "outbox" ? { ...redis, delivery: "outbox", db } : redis,
);
const schema = projectAccessSchema(db, events);
```

The worker locks pending rows and deletes them after a successful Redis publish. A crash after acknowledgement but before the deletion commits can redeliver the event. `projectStateReceiver` discards duplicates and stale versions. When changing channels or returning to direct delivery, keep the old channel's worker running until it drains pending rows.

The guarantee ends when Redis accepts the publish. Redis Pub/Sub keeps no history. Disconnected browsers recover the latest state through `projectState` on reconnection.

On MySQL and PostgreSQL, you can verify delivery between two HTTP servers, conflicts, updates during disconnection and recovery, and recovery when only the Redis subscription connection drops.

```sh
TEST_DB_PORT=3308 TEST_PG_PORT=5433 \
  TEST_REDIS_URL=redis://127.0.0.1:6379 yarn tsx --test test/integration/multi-db/project-live.integration.ts
```
