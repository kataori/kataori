# Share a database schema and generate migration SQL

Define the physical schema once in `@kataori/db/schema`. Both `@kataori/entity` and `@kataori/migration` consume it.

```text
@kataori/entity ────→ @kataori/db/schema ←──── @kataori/migration
  Public model          Physical schema           Schema diff SQL
```

- [Schema definitions, types, and constraints](../packages/db/README.md#shared-table-definitions)
- [Choose the fields exposed by an entity](../packages/entity/README.md#build-entities-from-the-database-schema)
- [Configuration, CLI, generation API, and supported features](../packages/migration/README.md)

Start with the following CLI commands. Include every managed table in the config's `tables` array.

```sh
yarn add -D @kataori/migration
yarn kataori-migration init --dialect postgres
yarn kataori-migration generate init
yarn kataori-migration check
```

The config file determines the base path for `outDir`. Each `generate` writes `migration.sql` and `snapshot.json` to a numbered directory and automatically reads the latest snapshot on the next run. `check` exits with code 1 for changes that still need a migration. [CLI usage](../packages/migration/README.md#configuration-and-cli)

## Start with an existing database

For existing tables in MySQL or PostgreSQL, configure `connect` and start with an empty `tables` array. This example assumes a config file in the project root.

```sh
yarn kataori-migration dump-schema --out ./db/schema.ts
```

Import the generated array into your config with `import { tables } from "./db/schema.js";`. Preview the initial DDL with `yarn kataori-migration generate initial --dry-run`. Apply the initial DDL to an empty database. For a live database, create the files with `generate initial`, compare schemas with `baseline 000001_initial --dry-run`, then register the initial history with `baseline 000001_initial`. When migrating from `sasat`, configure the legacy ledger name and a new migration directory before import. [Adopt a live database](adopting-existing-databases.md) · [Import coverage and limitations](../packages/migration/README.md#import-a-schema-from-an-existing-database)

## Checks for CI and deployment

| Question | Command | What it compares |
| --- | --- | --- |
| Did you generate a migration for every schema change? | `kataori-migration check` | Table definitions against the latest generated snapshot, offline |
| Can this database adopt the initial migration? | `kataori-migration baseline 000001_initial --dry-run` | Initial snapshot against the live database, without writing to the new ledger |
| Have all deployed migrations been applied? | `kataori-migration status --check` | Shipped history against the database ledger |
| Has someone changed the schema since the last migration? | `kataori-migration drift` | Last applied snapshot against the live schema |

Run `check` in CI, then `status --check` and `drift` after deployment. Each exits with code 1 when it detects the corresponding discrepancy. [Database checks](../packages/migration/README.md#apply-migrations-to-the-database)

## Generate SQL from a schema diff

Declare foreign keys in the table's `foreignKeys` and unique indexes with `unique: true` under `indexes`. The generator supports single-column, composite, self-referencing, and cyclic foreign keys, including changes to `ON DELETE` and `ON UPDATE`. [Foreign key examples](../packages/migration/README.md#foreign-keys)

Declare row constraints in `table().checks` with a constraint name and SQL expression. For example, `checks: { products_range: "minimum <= maximum" }` applies to both INSERT and UPDATE. [CHECK constraints and NULL](../packages/migration/README.md#check-constraints)

Call `generateMigration({ dialect, tables })` for the first migration. Pass the previous generated snapshot as `previous` on later calls. Generation is independent of the live database. Changing an entity without changing its physical schema produces no SQL.

```ts
import { readFileSync, writeFileSync } from "node:fs";
import { generateMigration, parseSnapshot, serializeSnapshot } from "@kataori/migration";
import { users } from "./schema.js";

const previous = parseSnapshot(readFileSync("migrations/001.snapshot.json", "utf8"));
const plan = generateMigration({ dialect: "postgres", tables: [users], previous });
if (plan.sql) {
  console.log(plan.warnings);
  writeFileSync("migrations/002.sql", plan.sql, { flag: "wx" });
  writeFileSync("migrations/002.snapshot.json", serializeSnapshot(plan.snapshot), { flag: "wx" });
}
```

Include every managed table in `tables`. Removing one schedules a DROP. Review the SQL before applying it. Supply custom SQL for renames, explicit type conversions, or data migration.

Use the API or CLI to generate SQL and the CLI to save history and apply changes with `kataori-migration migrate`. Return a new DB client from `connect()` and inspect progress with `status`. The CLI manages the ledger, lock, and checksums. `drift` compares the last applied snapshot with the live database and reports the object name and expected and actual values. MySQL can partially apply DDL. Inspect the database after a failure, then reconcile the ledger with `resolve`. The legacy CLI uses a separate definition format and history. [Connection configuration and recovery](../packages/migration/README.md#apply-migrations-to-the-database)

In this repository, run `yarn playground:migration` for MySQL or `yarn playground:migration postgres` for PostgreSQL to see SQL and warnings for example changes without connecting to a database.

Build a standalone runner with `yarn kataori-migration build --out migration.cjs`. It includes the generated history, config code, and database driver. Run `node migration.cjs migrate` on the target using the same ledger as the regular CLI. [Standalone builds and limitations](../packages/migration/README.md#distribute-a-single-javascript-file)
