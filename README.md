# Kataori

Kataori lets you share TypeScript table definitions across MySQL or PostgreSQL, entities, and GraphQL.

| Package | Purpose |
| --- | --- |
| [@kataori/db](packages/db/README.md) | Table definitions, SQL expressions, connections, and transactions |
| [@kataori/entity](packages/entity/README.md) | Typed reads and writes, relations, GraphQL, and subscriptions |
| [@kataori/migration](packages/migration/README.md) | Generate and apply schema changes, adopt existing databases, run seeds, and generate ER diagrams |
| [@kataori/cli](packages/cli/README.md) | Shared `kataori` command for schema generation, migrations, and other development tasks |

## Development

Use Node.js 22 or later and the version of Yarn 4 pinned in this repository.

```sh
yarn install --immutable
yarn build
yarn test:typecheck
yarn test
```

See the [application guide](docs/v2-application.md), [guide to adopting an existing database](docs/adopting-existing-databases.md), and [playground](examples/playground/README.md) for examples. The repository also includes [database and distribution tests](test/README.md) and [release instructions](docs/releases/0.1.0.md).
