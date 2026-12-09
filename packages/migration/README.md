# @kataori/migration

Generate MySQL and PostgreSQL migration SQL by comparing table definitions from `@kataori/db/schema`. Requires Node.js 22 or later.

```ts
import { column, table } from "@kataori/db/schema";
import { generateMigration, serializeSnapshot } from "@kataori/migration";

const users = table("users", {
  id: column.bigint().autoIncrement(),
  name: column.varchar(100),
  email: column.varchar(255),
}, {
  primaryKey: ["id"],
  indexes: { users_email: { columns: ["email"], unique: true } },
});

const plan = generateMigration({ dialect: "postgres", tables: [users] });
console.log(plan.sql);
console.log(plan.warnings);
console.log(serializeSnapshot(plan.snapshot));
```

For the next migration, read the last saved JSON with `parseSnapshot` and pass it as `previous`. Include **every managed table** in `tables`. A previously present table omitted from the new list is treated as a deletion. With no changes, `sql` is an empty string.

New `CREATE TABLE` statements and Markdown schema documents order columns as written in the second argument to `table()`. For example, `{ id, name, email }` puts `id` first in SQL. Multiple new columns on an existing table are appended in definition order. Reordering existing column definitions alone generates no SQL.

- `createSnapshot(tables, dialect)` validates and normalizes the schema.
- `parseSnapshot(jsonOrObject)` validates a saved snapshot.
- `serializeSnapshot(snapshot)` produces deterministically ordered JSON.
- `generateMigration({ dialect, tables, previous? })` returns `statements`, `sql`, `warnings`, `destructive`, and the next `snapshot`.

Track SQL and its snapshot together in version control. The snapshot represents the expected state after applying the SQL. If you edit generated SQL, check that its final state still matches.

In addition to generation through the API and CLI, the package supports applying migrations, recording applied history, and database locking. Use `drift` to check the live database. Down migrations are not generated automatically.

Supported changes include adding or dropping tables and columns, changing types, nullability and literal defaults, creating tables with primary keys, ordinary and unique indexes, and adding, changing, or dropping foreign keys and CHECK constraints. Drops and type changes set `destructive` and emit warnings. Adding required columns, disallowing NULL, and adding unique indexes also warn. Renames are never inferred. Changes to primary-key composition or auto-increment, expression defaults other than current time, and unsupported database-specific types require custom SQL. When adopting a database, verify the snapshot against the actual database.

MySQL supports TINYINT, SMALLINT, MEDIUMINT, INTEGER, and BIGINT, each optionally UNSIGNED. PostgreSQL supports SMALLINT, INTEGER, and BIGINT. PostgreSQL rejects TINYINT. Before narrowing an integer type, confirm existing data fits.

### Enums and PostgreSQL-specific types

`column.enum(typeName, labels)` works on MySQL and PostgreSQL. Declaration order determines database sort order. TypeScript represents the labels as a string literal union.

```ts
import { column, table } from "@kataori/db/schema";

const state = column.enum("order_state", ["draft", "paid", "shipped"]);
export const orders = table("orders", {
  id: column.integer(),
  state: state.default("draft"),
}, { primaryKey: ["id"] });
```

MySQL generates a per-column `ENUM('draft','paid','shipped')`. PostgreSQL first generates `CREATE TYPE "order_state" AS ENUM (...)` and shares identical named definitions across columns. Removing the final reference generates `DROP TYPE`. Added labels are detected automatically. On PostgreSQL, add a new label and set it as a column default in separate migrations. Renaming, deleting, or reordering existing PostgreSQL labels requires custom SQL.

Define PostgreSQL-specific columns as follows.

```ts
export const events = table("events", {
  id: column.integer(),
  payload: column.jsonb(),
  tags: column.array(column.text()),
  history: column.array(state),
  occurred_at: column.timestamptz(),
}, { primaryKey: ["id"] });
```

| Column | TypeScript value | Input and output |
| --- | --- | --- |
| `jsonb()` | `JsonValue` | Objects, arrays, strings, finite numbers, booleans, or null |
| `array(element)` | Array of the element type | One-dimensional. Elements cannot have defaults, auto-generation, or nullable modifiers. Use `.nullable()` for a nullable array column. |
| `timestamptz()` | `string` | Timestamp with offset. PostgreSQL strings retain up to six fractional-second digits. |

JSONB numbers are read as JavaScript `number`. Use strings or a `decimal` column for values requiring exact precision.

SQL defaults for JSONB and arrays require custom SQL except `DEFAULT NULL` on nullable columns. Fixture `insert` accepts structured values directly. In entity write handlers or SQL parameters, encode structured values with methods such as `events.columns.payload.encode({ source: "app" })` or `events.columns.tags.encode(["new"])`. Enum labels cannot contain backslashes or NUL.

### MySQL character sets and collations

Specify table defaults in the third argument to `table`. Override either or both per `varchar`, `text`, or `enum` column with `.charset()` and `.collation()`.

```ts
const users = table("users", {
  id: column.uuidv7(),
  name: column.varchar(100),
  external_code: column.varchar(40).charset("ascii").collation("ascii_bin"),
}, {
  primaryKey: ["id"],
  charset: "utf8mb4",
  collation: "utf8mb4_0900_ai_ci",
});
```

In this example, `name` inherits the table defaults on creation and `external_code` is case-sensitive. Generated SQL and `doc` include both settings, and `drift` checks explicitly managed settings. These options raise a generation error for PostgreSQL.

Changing a table default affects columns subsequently added or redefined. Set the column explicitly to convert existing data. Removing both table options stops managing the defaults while preserving applied values. Removing a column override redefines that column with the table defaults. Narrowing a character set can make values unrepresentable, and changing a collation may introduce duplicate unique keys.

### UUID storage

UUID columns generate PostgreSQL UUID or MySQL `BINARY(16)`. `uuidv4()` and `uuidv7()` configure application-side generation on create, so switching between them produces no SQL diff. Neither defines a SQL DEFAULT generator.

Pass UUID strings to Entity and fixtures. MySQL stores bytes in an order preserving UUIDv7 time ordering. In raw SQL, look up values using `WHERE id = UUID_TO_BIN(?, 0)` and read strings with `BIN_TO_UUID(id, 0)`. When upgrading from the unreleased `CHAR(36)` definition, recreate the development database and migration history from the new definition. [InnoDB indexes](https://dev.mysql.com/doc/refman/8.4/en/innodb-index-types.html) · [RFC 9562 undefined.7](https://www.rfc-editor.org/rfc/rfc9562.html#section-5.7)

## Generate schema documentation

`doc` generates Markdown from the current configuration's `tables`, including SQL types, nullability, defaults, auto-increment, primary keys, indexes, foreign keys and referential actions, and named CHECK constraints and predicates. Use it before creating a database connection or migration history.

```ts
import { column, table } from "@kataori/db/schema";
import { generateSchemaDoc } from "@kataori/migration";

const users = table("users", {
  id: column.uuidv7().comment("User ID generated by the application at registration"),
  name: column.varchar(100).comment("Name displayed on the profile"),
}, {
  primaryKey: ["id"],
  comment: "Registered application users",
});

const markdown = generateSchemaDoc({ dialect: "postgres", tables: [users] });
```

```sh
yarn kataori-migration doc
yarn kataori-migration doc --config ./config/migration.ts --out ./docs/schema.md
```

Print to stdout or specify a `.md` file relative to the working directory with `--out`. Parent directories are created as needed and rerunning updates the file. Table and column comments are plain text for documentation. Editing only comments affects the next `doc` output without changing migration SQL or snapshot diffs.

### Mermaid ER diagrams

`doc --format mermaid` generates Mermaid source showing configured tables, columns, and foreign keys. No database connection is required.

```sh
yarn kataori-migration doc --format mermaid
yarn kataori-migration doc --format mermaid --out ./docs/schema.mmd
```

Save to `.mmd` or `.mermaid`. For GitHub Markdown, paste stdout into a `mermaid` code block. The programmatic API is `generateErDiagram({ dialect, tables })` from `@kataori/migration`.

For example, a required `posts.author_id` referencing `users.id`, with multiple posts per author, generates the following diagram.

```mermaid
erDiagram
    "posts" {
        integer id PK
        integer author_id FK
    }
    "users" {
        integer id PK
    }
    "users" ||..o{ "posts" : "posts_author (id to author_id)"
```

Columns appear in definition order with shared schema type names. `PK` marks primary-key components, `FK` foreign-key components, and `UK` columns individually covered by a unique index. Each composite foreign key has one edge labeled with the constraint name and ordered parent-child column mapping. A nullable child key component makes the parent optional. If the foreign key covers every column of a child primary or unique key, a parent has at most one child. An edge is solid if every foreign-key column belongs to the child's primary key, otherwise dashed.

## Scaffold entities

`scaffold-entities` reads the configured `tables` and creates an editable TypeScript file per table with a primary key. No database connection or applied migration history is required. Install `@kataori/entity`, `@kataori/db`, and `graphql` in the consuming app.

```sh
yarn kataori-migration scaffold-entities --out ./src/entities
```

The default output is `entities/` under the working directory. If the configuration imports tables from `src/schema.ts`, specify that same module so generated code can import physical definitions directly. Export each target table with a primary key as a named export from the schema module.

```sh
yarn kataori-migration scaffold-entities --config ./config/migration.ts --schema ./src/schema.ts --out ./src/entities
```

| File | Contents and behavior on regeneration |
| --- | --- |
| `schema.generated.ts` | Generated references to the original `table()` definitions and foreign-key joins. Rerun the command after schema changes. |
| `entity.<table>.ts` | Application-owned entity. Created once, then preserves edits. After a table is removed, the CLI lists files requiring review. |

For example, if the `posts_author` constraint references `users.id` from `posts.author_id`, choose the exposed columns and relation in `entity.posts.ts` as follows.

```ts
import { entityFromTable } from "@kataori/entity";
import { schema } from "./schema.generated.js";

const source = schema.posts;
const author = source.relations.posts_author;
export const Entity_posts = entityFromTable("Entity_posts", source.table, ["id", "title"])
  .addEntityField("author", author.target, author)
  .build();
```

Initially, only primary-key columns are public. Composite keys retain definition order. Columns starting with GraphQL's reserved `__` prefix are excluded. Each foreign key generates a source-to-target join by constraint name, comparing all corresponding columns for composite keys. To expose the relation, enable the `.addEntityField()` example in the editable file and register the target entity with the runner. Define inverse lists, virtual relations, permission and tenant scopes there as well. Explicitly choose which new columns and foreign keys to expose.

Without `--schema`, the generated file imports the migration config. Named table exports are referenced by name. Other tables are matched by position in `tables` and by table name. For inline definitions, `defineMigrationConfig({ dialect, tables: [...] })` retains each table's type. Regenerate and type-check editable files after reordering tables or changing a primary key. The CLI explains skipped keyless tables and relations that reference them.

## CHECK constraints

Supply constraint names and SQL predicates in `table()`'s `checks`. A constraint can reference one or more columns in the same row.

```ts
const products = table("products", {
  id: column.integer(),
  price: column.decimal(12, 2),
  minimum: column.integer(),
  maximum: column.integer(),
}, {
  primaryKey: ["id"],
  checks: {
    products_price_nonnegative: "price >= 0",
    products_range: "minimum <= maximum",
  },
});
```

`generate` emits SQL to add, change, and drop constraints. The database rejects INSERT or UPDATE when a predicate is false. To disallow NULL results, use NOT NULL columns or include `IS NOT NULL` in the predicate. Adding or changing a constraint also checks existing rows.

`dump-schema` imports enforced, validated constraints with names and expressions, and `doc` lists their predicates. It rejects constraints with different enforcement semantics, including MySQL `NOT ENFORCED` and PostgreSQL `NOT VALID` or `NO INHERIT`.

Use SQL for the target database. SQL comments, statement separators, backslash escapes, and dollar quoting are unsupported. Escape a single quote in strings as `''`. `drift` compares presence, expression, and enforcement. If the database rewrites a complex expression, equivalent SQL can still appear as a textual difference. Use `dump-schema` to inspect the stored expression.

## Foreign keys

Declare the constraint name and target in the table's `foreignKeys`. `references.table` names the physical database table.

```ts
import { column, table } from "@kataori/db/schema";

const users = table("users", {
  id: column.uuidv7(),
}, { primaryKey: ["id"] });

const posts = table("posts", {
  id: column.uuidv7(),
  authorId: column.uuid().nullable(),
}, {
  primaryKey: ["id"],
  foreignKeys: {
    posts_author: {
      columns: ["authorId"],
      references: { table: users.name, columns: ["id"] },
      onDelete: "SET NULL",
      onUpdate: "CASCADE",
    },
  },
});
// defineMigrationConfig({ dialect: "postgres", tables: [users, posts] })
```

To assign a post author, pass the UUID from `users.id` to `posts.authorId`. Even when GraphQL exposes `user:<uuid>`, both keys join directly on the UUID. [GraphQL definitions and queries](../../docs/uuid-global-ids.md)

- Define composite keys by listing `columns` and `references.columns` in corresponding order. For example, `columns: ["tenantId", "authorId"], references: { table: "users", columns: ["tenantId", "id"] }` requires a primary key or UNIQUE index on `["tenantId", "id"]` in users.
- `onDelete` and `onUpdate` accept `"NO ACTION"` (default), `"RESTRICT"`, `"CASCADE"`, or `"SET NULL"`. For `SET NULL`, all referencing columns must be `.nullable()`. `SET DEFAULT` and deferred constraints are unsupported.
- Include referenced tables in `tables`. Generation validates target columns, primary or unique key coverage, column count and order, and matching SQL types including length and precision. TypeScript checks source column names. String target column names are checked at generation.
- Self-references and cycles are supported. Foreign keys are added after tables and indexes exist and dropped before changing dependent columns, indexes, or tables. Invalid existing references fail on apply. Database-specific CASCADE restrictions still apply.
- Use a MySQL engine enforcing foreign keys, such as InnoDB. If no index begins with the referencing columns, the generator creates an ordinary index named for the constraint and manages it in the snapshot. PostgreSQL requires explicit `indexes` for an index on referencing columns.
- MySQL constraint names must be unique across managed tables. PostgreSQL requires uniqueness per table. Configure entity relations separately. Database CASCADE bypasses entity scopes and permission checks.

Foreign keys work with the ordinary CLI and the single-file build. Older snapshots without foreign keys remain readable. To adopt manually created foreign keys, verify them against the live database and adjust migration SQL. Handwritten constraints are not automatically recognized during generation.

## Configuration and CLI

```sh
yarn add @kataori/db
yarn add -D @kataori/migration
yarn kataori-migration init --dialect postgres
```

`init` creates `./kataori-migration.config.ts` and preserves existing files. If schemas live in another module, list every table as follows.

```ts
// kataori-migration.config.ts
import { defineMigrationConfig } from "@kataori/migration";
import { users, posts } from "./src/schema.js";

export default defineMigrationConfig({
  dialect: "postgres", // You can also use mysql.
  tables: [users, posts],
  outDir: "./migrations",
});
```

```sh
yarn kataori-migration generate init
# Edit the schema before generating the next migration.
yarn kataori-migration generate add_email
yarn kataori-migration check
# Preview the SQL without saving it.
yarn kataori-migration generate preview --dry-run
# Choose a configuration file explicitly.
yarn kataori-migration generate add_email --config ./config/migration.ts
```

- `generate <name>` compares against the latest generated snapshot and saves SQL and snapshot together when changes exist. Warnings go to stderr.
- `check` exits with 0 for no diff and 1 for ungenerated changes or configuration or history errors. Use it in CI to catch missing migrations. It compares generated history, without checking the live database or applied SQL.
- `generate --dry-run` prints SQL and warnings without modifying history.
- `init --dialect mysql|postgres` creates a sample configuration, defaulting to mysql. Use `--config` to select the path.

Names must contain 1–64 lowercase letters, digits, underscores, or hyphens, starting with a lowercase letter or digit. Generation is offline and requires no driver or connection settings.

```text
migrations/
  000001_init/
    migration.sql
    snapshot.json
  000002_add_email/
    migration.sql
    snapshot.json
```

`outDir` is relative to **the directory containing the config file** and defaults to `./migrations`. Reserve it for the CLI and commit both SQL and snapshots. Missing or duplicate sequence numbers and incomplete files are errors. If two branches generate the same sequence number, regenerate the unapplied change against the latest merged history.

The CLI loads `.ts`, `.mts`, `.cts`, `.js`, `.mjs`, and `.cjs` configs. It looks for `kataori-migration.config.*` in the working directory. Specify `--config` if several match. Use a default export for ESM or `module.exports` for CommonJS. Local TypeScript imports are compiled, allowing use from Node.js 22. Config files execute as code. Set environment variables before starting because `.env` is not loaded automatically.

Loading a config creates a temporary module next to the file and deletes it afterward. Even `check` and `--dry-run` require write access to the config directory.

During generation, `.kataori-migration.lock` prevents concurrent writers. SQL and snapshot are published together from a temporary directory. If a crash leaves the lock or `.pending-*` entries, verify no generator is running before removing them. Database application uses a separate lock.

## Import a schema from an existing database

`dump-schema` inspects tables in the connected MySQL database or PostgreSQL `current_schema()` and generates an editable TypeScript module. Define `connect` in the config. You can start with `tables: []`.

```sh
yarn kataori-migration dump-schema                       # Preview on stdout
yarn kataori-migration dump-schema --out ./db/schema.ts  # Save to a new file
```

Import `tables` with `import { tables } from "./db/schema.js";` and pass it to `defineMigrationConfig({ dialect, connect, tables })`. Individual named exports such as `table_users` work with `scaffold-entities --schema ./db/schema.ts` and `entityFromTable`. Preview the initial DDL with `generate initial --dry-run`. Apply initial DDL to an empty database. To continue managing a live database, configure `legacyHistoryTable` before import if needed, generate the initial migration, and record it with `baseline`. [Migrate from legacy sasat](../../docs/adopting-existing-databases.md)

- Tables without primary keys are supported. Import covers physical column order, types, nullability, supported literal defaults, primary keys, named CHECK constraints, ordinary B-tree and unique indexes, and same-schema composite foreign keys. Table and column comments become documentation comments. MySQL character sets and collations are also imported.
- MySQL `BINARY(16)` maps to `column.uuid()` and `TINYINT(1)` to `column.boolean()`. MySQL inline enums use the column name as their logical type name. PostgreSQL enums preserve database names and label order. Add application-side UUID v4/v7 generation if needed.
- MySQL TINYINT, SMALLINT, MEDIUMINT, INT, and BIGINT UNSIGNED retain `{ unsigned: true }`. PostgreSQL also imports `date`, `time[(p)] without time zone`, `char(n)`, `real`, and `double precision`.
- PostgreSQL ordinary `UNIQUE` constraints become unique indexes of the same name and primary keys retain column order. Auto-numbering distinguishes `GENERATED BY DEFAULT AS IDENTITY`, `GENERATED ALWAYS AS IDENTITY`, and owned sequences for `smallserial / serial / bigserial`. PostgreSQL names SERIAL sequences on recreation. `now()` and `CURRENT_TIMESTAMP` become `.defaultNow()`. Sequence state and settings, table rows, views, privileges, and `_kataori_migrations` are excluded.
- Unsupported column types, generated columns, unsupported expression defaults such as shared-sequence `nextval`, triggers, partial or expression indexes, and cross-schema foreign keys stop import with an error. Use a connection that can inspect the relevant catalogs and avoid concurrent DDL during import.
- `--out` resolves relative paths against the working directory and creates a new `.ts` file. Existing files and paths within migration history are rejected. To obtain the same source string programmatically, import `dumpDatabaseSchema` from `@kataori/migration` and call `await client.withTransaction(tx => dumpDatabaseSchema(tx))`.

## Mark the initial migration as applied on a live database

`baseline <name>` compares the first migration's snapshot against the live database using the same coverage as `drift`. Include initial schema SQL capable of creating the schema in an empty database.

```sh
yarn kataori-migration baseline 000001_initial --dry-run
yarn kataori-migration baseline 000001_initial
```

On a match, it records only the name, checksum, and applied status. Dry runs and mismatches do not even create the history table. The CLI and distribution bundle use the same database lock and validation. Baseline covers only the first migration. Apply subsequent migrations with `migrate`.

To retain legacy `sasat` history, set the actual table name, for example `legacyHistoryTable: "__migrate__"`, and choose an `outDir` separate from the old history. This excludes the legacy table from `dump-schema`, `baseline`, and `drift`. Programmatic import accepts `dumpDatabaseSchema(tx, { legacyHistoryTable: "__migrate__" })`. [From configuration through the next migration](../../docs/adopting-existing-databases.md)

## Apply migrations to the database

Install the driver, configure `connect`, and create the target database beforehand.

```sh
yarn add pg # Use mysql2 for MySQL.
```

```ts
import { PostgresClient } from "@kataori/db/postgres";
import { defineMigrationConfig } from "@kataori/migration";
import { users, posts } from "./src/schema.js";

export default defineMigrationConfig({
  dialect: "postgres",
  tables: [users, posts],
  outDir: "./migrations",
  connect: () => new PostgresClient({
    connectionString: process.env.DATABASE_URL,
  }),
});
```

For MySQL, return `MysqlClient` or `MysqlPoolClient` from `@kataori/db/mysql`.

```ts
connect: () => new MysqlClient({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
})
```

`migrate`, `status` (including `--check`), `drift`, `resolve`, and `seed` with seeds to run acquire a client through `connect()`. `seed --list` reads only configured names. Return a new client each time. The command calls `release()` at the end. `generate` and `check` run offline. Set environment variables before invoking commands.

```sh
yarn kataori-migration generate add_email
yarn kataori-migration status
yarn kataori-migration migrate
yarn kataori-migration status
```

- `migrate` executes pending local SQL in sequence order. It does nothing when all migrations are applied and never regenerates SQL from current `tables`.
- `status` shows each migration as `pending`, `running`, `applied`, or `failed`. Successful inspection exits with 0. Use `check` separately in CI for ungenerated diffs.
- Database commands also accept `--config <file>`.

At deployment, run `kataori-migration status --check` to verify all generated migrations were applied. An empty or fully applied history succeeds. Pending, running, or failed entries produce exit code 1 and the first affected migration name and status. The bundle supports `node migration.cjs status --check`. Like ordinary status, it initializes the history table without executing migration SQL.

`_kataori_migrations` stores filenames, checksums, and states. Its name is reserved and unavailable to schema definitions and migration SQL. Even `status` creates the history table on first use. Editing or deleting applied SQL or snapshots causes an error. Use `drift` to verify live table structure.

The command takes a database advisory lock and runs all work on the same dedicated connection. Concurrent attempts fail immediately. The dedicated connection is discarded on completion to release the lock. Pools of size one are supported. Custom DBClients must support `supportsTransactionConnectionPolicy` and connection discard.

PostgreSQL commits each migration's SQL and applied status in the same transaction. MySQL DDL can commit implicitly, so whole-migration rollback is not guaranteed. Failed or interrupted migrations are never automatically restarted from the beginning. If the commit outcome is unknown, inspect `status` and the live database.

## Check for live schema drift

`yarn kataori-migration drift` compares the most recently **applied** snapshot with the live database. Bundles provide the same check with `node migration.cjs drift`. Differences report `expected` and `actual` per object and produce exit code 1. `<absent>` means the object is missing on that side.

```text
Schema drift check against 000002_profile:
users.column email: expected VARCHAR(120) NULL, actual VARCHAR(60) NULL
users.column nickname: expected <absent>, actual VARCHAR(40) NULL
users.index users_email: expected UNIQUE BTREE (email), actual <absent>
```

- The check covers ordinary tables in the connected MySQL database or PostgreSQL `current_schema()`. It compares table and column presence, types, nullability, defaults, auto-increment, primary keys, index column order and uniqueness, foreign-key targets, column order and referential actions, and CHECK constraint names, expressions, and enforcement. The history table and unmanaged objects such as views, triggers, and privileges are excluded.
- With no applied history, the expected schema is empty. Pending files do not contribute changes. A `running` or `failed` entry reports both its name and differences from the last applied state.
- Matching schemas exit with 0. The check uses the migration connection lock without creating a history table or repairing differences. Also use `status --check` at deployment to detect pending history.

## Distribute a single JavaScript file

```sh
# Generate SQL from the schema changes and review it.
yarn kataori-migration generate add_email
# Bundle the migration history, configuration, runner, and selected database driver.
yarn kataori-migration build --out migration.cjs
# Build an ES module.
yarn kataori-migration build --out migration.mjs
```

`--out` resolves against the working directory and defaults to `migration.cjs`. You can also pass `--config <file>`. Choose a `.cjs` or `.mjs` output. Build requires generated history and does not generate outstanding schema changes.

The deployment target needs only the artifact and Node.js 22 or later. The original config, SQL directory, and `node_modules` are unnecessary.

```sh
node migration.cjs list       # List the embedded history without connecting to the database.
node migration.cjs status
node migration.cjs migrate
node migration.cjs resolve 000003_add_email --applied
```

`migrate`, `status`, `resolve`, database locking, checksums, and recovery behave as in the CLI. The bundle recognizes history already applied through the CLI. Running without arguments or with `--help` or `list` skips config evaluation and database access.

The bundle uses your config's `connect()`. Read connection settings and credentials from `process.env`. Build evaluates the config for history location and dialect without calling `connect()` or saving environment values as a config object. The config source itself is bundled, so hardcoded credentials would be included. Set environment variables on the deployment target. The dialect is fixed at build time.

The bundle includes standard drivers used by `MysqlClient`, `MysqlPoolClient`, and `PostgresClient`. Install the selected `mysql2` or `pg` at build time. PostgreSQL `pg-native` is unsupported. Custom dependencies must be statically bundleable. Dynamic import paths and external files are not embedded automatically. Deploy separately any files required at runtime, such as TLS certificates. Choose `.mjs` for configs using top-level await.

A failed build preserves an existing artifact. Config sources and generated history cannot be used as output paths.

## Load initial data with seeds

Register named functions in `seeds` in `kataori-migration.config.ts`. For example, assign fixed IDs to development roles so other fixtures can reference them.

```ts
import { defineMigrationConfig } from "@kataori/migration";
import { createTestFactory } from "@kataori/migration/testing";
import { roles, connect } from "./database.js";

export default defineMigrationConfig({
  dialect: "postgres",
  tables: [roles], // id: integer, name: varchar
  connect,
  seeds: [{
    name: "roles",
    async run(tx) {
      const existing = await tx.query`SELECT id FROM roles WHERE id = ${1}`;
      if (!existing.length) {
        await createTestFactory(roles).insert(tx, { id: 1, name: "admin" });
      }
    },
  }],
});
```

```sh
yarn kataori-migration seed --list
yarn kataori-migration migrate
yarn kataori-migration seed roles
yarn kataori-migration seed
```

`--list` prints names in declaration order without connecting. Specify a name to run only that seed or omit it to run every seed in order. Register parents before children. Bundles support `node migration.cjs seed [name]`.

Every explicit invocation runs the selected seeds. There is no applied seed history, so repeatable seeds should handle existing rows as above. All seeds in one invocation share one transaction and migration lock. If another process holds the lock, the command fails before starting. Await all writes on the supplied `tx`. A seed failure rolls back the invocation's DML. On MySQL, use transactional tables and keep implicitly committing DDL in migrations.

A seed's `run(tx)` can insert parents and children together with `await insertWithChildren(tx, { parent: roleFactory, values: { id: 1 }, children: grantFactory, rows: [{ name: "read" }] })`. Import `insertWithChildren` and the SQL recorder `createSqlRecorder` from `@kataori/migration/testing`. [Related fixtures and SQL count examples](../entity/README.md#create-parents-and-children-together)

The same entry point provides factory `build`, `buildMany`, and `withTestTransaction` for cleanup. Use Faker in factory defaults to generate data such as names for development seeds. Even a fixed random seed can repeat existing keys, so check existing rows before repeat inserts. [Factory example with Faker](../entity/README.md#generate-japanese-test-data-with-faker)

## Recover after a failure

```sh
yarn kataori-migration status
# After manually reverting every change in the migration, allow it to run again.
yarn kataori-migration resolve 000003_add_email --rolled-back
yarn kataori-migration migrate
# Alternatively, finish applying every change manually and mark the migration as applied.
yarn kataori-migration resolve 000003_add_email --applied
```

`resolve` handles only the final `running` or `failed` migration. **It changes history without executing or rolling back SQL.** Repair the live database first. `--rolled-back` deletes the failed entry so you can fix SQL and rerun. `--applied` records the current SQL and snapshot as applied. If files have already changed, first restore their original contents to match the checksum.

SQL files support generated statements and ordinary DDL and DML. Parsing accounts for quoted semicolons and comments. `DELIMITER`, stored programs, and transaction or session control statements are unsupported. Operations requiring execution outside a transaction, such as PostgreSQL `CREATE INDEX CONCURRENTLY`, are also unsupported. MySQL requires `autocommit=1` without `NO_BACKSLASH_ESCAPES`. PostgreSQL requires `standard_conforming_strings=on`.

## Development layout

The public API is re-exported from `src/index.ts`. Internal modules have the following responsibilities.

- `config.ts` defines and validates configuration.
- `cli/` implements commands, config loading, and history generation.
- `runner.ts` is the runtime entry point for single-file builds.
- `history.ts` loads generated SQL and snapshots and computes checksums.
- `exec/` handles database application, history consistency, locks, and SQL splitting.
- `types.ts` defines snapshots and migration plans.
- `snapshot.ts` validates, normalizes, reads, and writes snapshot JSON.
- `sql.ts` renders identifiers, types, defaults, and column definitions.
- `generateMigration.ts` detects diffs, orders SQL, emits warnings, and flags destructive changes.

Unit tests live alongside implementations in [`src/`](src/) as `x.test.ts`. `generateMigration.test.ts` covers SQL generation, `snapshot.test.ts` validates stored data, and `foreignKeys.test.ts` covers foreign-key diffs and validation. Run `yarn test:unit:migration`. Shared database cases live in [`test/integration/shared/`](../../test/integration/shared), with dialect entry points in `test/integration/mysql/` and `test/integration/postgres/`. [Test layout and commands](../../test/README.md)
