#!/usr/bin/env node
import { registerMigrationCommands } from "@kataori/migration/cli";
import { cac } from "cac";

async function main() {
  const cli = cac("kataori");
  registerMigrationCommands(cli);
  cli.help();
  cli.parse(process.argv, { run: false });
  if (!cli.matchedCommand) {
    if (cli.args.length) throw new Error(`Unknown command: ${cli.args[0]}`);
    if (!cli.options.help) cli.outputHelp();
    return;
  }
  await cli.runMatchedCommand();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
