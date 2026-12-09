import type { cac } from "cac";
import type { DatabaseAction } from "../exec/run.js";

export function registerDatabaseCommands(
  cli: ReturnType<typeof cac>,
  run: (
    action: DatabaseAction,
    options: { config?: string },
  ) => Promise<string[]>,
) {
  cli
    .command("seed [name]", "Run configured data seeds in definition order")
    .option("--list", "List seed names without opening a database connection")
    .action(async (name: string | undefined, options) => {
      for (const message of await run(
        { command: "seed", name, list: options.list },
        options,
      ))
        console.log(message);
    });
  cli
    .command(
      "baseline <name>",
      "Verify an existing database and record the initial migration as applied",
    )
    .option(
      "--dry-run",
      "Check the schema and history without writing to the database",
    )
    .action(async (name: string, options) => {
      for (const message of await run(
        { command: "baseline", name, dryRun: options.dryRun },
        options,
      ))
        console.log(message);
    });
  const descriptions = {
    migrate: "Apply pending generated migrations to the database",
    status: "Show database migration status",
    drift: "Compare the live database schema with the last applied snapshot",
  };
  for (const command of ["migrate", "status", "drift"] as const) {
    const registered = cli.command(command, descriptions[command]);
    if (command === "status")
      registered.option(
        "--check",
        "Fail if any migration is pending, running or failed",
      );
    registered.action(async (options) => {
      const messages = await run(
        command === "status" ? { command, check: options.check } : { command },
        options,
      );
      for (const message of messages) console.log(message);
    });
  }
  cli
    .command(
      "resolve <name>",
      "Resolve a failed migration after manually repairing the database",
    )
    .option("--applied", "Record that all migration effects have been applied")
    .option(
      "--rolled-back",
      "Record that all migration effects have been undone; allow a retry",
    )
    .action(async (name: string, options) => {
      if (!!options.applied === !!options.rolledBack)
        throw new Error("Choose exactly one of --applied or --rolled-back");
      const messages = await run(
        {
          command: "resolve",
          name,
          resolution: options.applied ? "applied" : "rolled-back",
        },
        options,
      );
      for (const message of messages) console.log(message);
    });
}
