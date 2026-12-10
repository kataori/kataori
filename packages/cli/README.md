# @kataori/cli

Install this package to run the shared `kataori` command. It requires Node.js 22 or later. For a project with a TypeScript migration config and table definitions, install the packages used by the config as well.

```sh
yarn add @kataori/db
yarn add -D @kataori/cli @kataori/migration
yarn kataori init --dialect postgres
yarn kataori generate initial --dry-run
```

Run `yarn kataori --help` to list commands and `yarn kataori <command> --help` for options. The CLI registers migration commands from `@kataori/migration/cli`. After configuring a connection and generating a migration, apply it with `yarn kataori migrate`. See the [migration guide](../migration/README.md#configuration-and-cli) for configuration, database drivers, and deployment.

## Adding commands from another Kataori package

Keep each command's implementation in the package that owns the feature. Export a registration function that accepts the shared CAC instance and call it alongside `registerMigrationCommands(cli)` in the CLI entry point before parsing arguments. This keeps help, command dispatch, and the `kataori` executable in one place.
