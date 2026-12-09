import type { DatabaseDialect } from "@kataori/db";
import { cac } from "cac";
import { registerDatabaseCommands } from "./cli/databaseCommands.js";
import { type MigrationConfig, validateConfig } from "./config.js";
import { runMigrations } from "./exec/run.js";
import type { MigrationEntry } from "./history.js";

/** Runtime for artifacts produced by kataori-migration build. */
export async function runMigrationBundle(
  bundle: {
    dialect: DatabaseDialect;
    entries: readonly MigrationEntry[];
    loadConfig: () => Promise<MigrationConfig>;
  },
  argv = process.argv,
): Promise<void> {
  const cli = cac("migration");
  cli
    .command(
      "list",
      "List embedded migrations without connecting to the database",
    )
    .action(() => {
      for (const entry of bundle.entries) console.log(entry.name);
    });
  registerDatabaseCommands(cli, async (action) => {
    const config = validateConfig(await bundle.loadConfig());
    if (config.dialect !== bundle.dialect)
      throw new Error(
        "Runtime dialect differs from the built migration bundle",
      );
    return runMigrations(config, bundle.entries, action);
  });
  cli.help();
  cli.parse(argv, { run: false });
  if (!cli.matchedCommand) {
    if (cli.args.length) throw new Error(`Unknown command: ${cli.args[0]}`);
    if (!cli.options.help) cli.outputHelp();
    return;
  }
  await cli.runMatchedCommand();
}
