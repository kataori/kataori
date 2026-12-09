#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { link, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { cac } from "cac";
import { dumpDatabaseSchema } from "../exec/dumpDatabaseSchema.js";
import { runDatabaseCommand, withMigrationClient } from "../exec/run.js";
import { generateErDiagram } from "../generateErDiagram.js";
import { generateSchemaDoc } from "../generateSchemaDoc.js";
import type { MigrationPlan } from "../types.js";
import { buildMigrationBundle } from "./build.js";
import { canonicalPath } from "./canonicalPath.js";
import { registerDatabaseCommands } from "./databaseCommands.js";
import {
  inspectMigration,
  validateMigrationName,
  writeMigration,
} from "./history.js";
import { initConfig } from "./init.js";
import { loadConfig } from "./loadConfig.js";
import { scaffoldEntities } from "./scaffoldEntities.js";

function warnings(plan: MigrationPlan) {
  for (const warning of plan.warnings) console.warn(`Warning: ${warning}`);
}

async function main() {
  const cli = cac("kataori-migration");
  cli.option(
    "-c, --config <file>",
    "Config module (default: kataori-migration.config.ts)",
  );
  cli
    .command(
      "init",
      "Create a migration config without overwriting existing files",
    )
    .option("--dialect <dialect>", "mysql or postgres", { default: "mysql" })
    .action(async (options) =>
      console.log(
        `Created ${await initConfig(options.config, options.dialect)}`,
      ),
    );
  cli
    .command(
      "generate <name>",
      "Generate SQL and a snapshot from schema changes",
    )
    .option("--dry-run", "Print SQL without writing migration history")
    .action(async (name: string, options) => {
      validateMigrationName(name);
      const config = await loadConfig(options.config);
      if (options.dryRun) {
        const { plan } = await inspectMigration(config);
        warnings(plan);
        console.log(plan.sql || "No schema changes.");
      } else {
        const result = await writeMigration(config, name);
        warnings(result.plan);
        console.log(
          result.directory
            ? `Created ${result.directory}`
            : "No schema changes.",
        );
      }
    });
  cli
    .command(
      "check",
      "Exit with code 1 if schema changes need a generated migration",
    )
    .action(async (options) => {
      const { plan } = await inspectMigration(await loadConfig(options.config));
      warnings(plan);
      if (plan.statements.length) {
        console.log(
          `Pending schema changes: ${plan.statements.length} SQL statements. Run kataori-migration generate <name>.`,
        );
        process.exitCode = 1;
      } else console.log("No schema changes.");
    });
  cli
    .command(
      "dump-schema",
      "Export live database tables as an editable TypeScript schema",
    )
    .option("--out <file>", "Create a new .ts file (default: stdout)")
    .action(async (options) => {
      const config = await loadConfig(options.config);
      let target: string | undefined;
      if (options.out !== undefined) {
        if (!/\.ts$/.test(options.out))
          throw new Error("Schema output must end in .ts");
        target = path.join(
          await canonicalPath(path.dirname(path.resolve(options.out))),
          path.basename(options.out),
        );
        const history = await canonicalPath(config.outDir);
        if (target === history || target.startsWith(history + path.sep))
          throw new Error(
            "Schema output must be outside the migration history directory",
          );
      }
      const source = await withMigrationClient(config, (client) =>
        client.withTransaction(async (tx) => {
          if (tx.dialect === "postgres")
            await tx.rawCommand(
              "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
            );
          return dumpDatabaseSchema(tx, {
            legacyHistoryTable: config.legacyHistoryTable,
          });
        }),
      );
      if (target === undefined) {
        process.stdout.write(source);
        return;
      }
      const parent = path.dirname(target);
      await mkdir(parent, { recursive: true });
      const temporary = path.join(parent, `.kataori-dump-${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, source, { flag: "wx" });
        await link(temporary, target);
      } finally {
        await rm(temporary, { force: true });
      }
      console.log(`Created ${target}`);
    });
  cli
    .command("doc", "Generate schema documentation or a Mermaid ER diagram")
    .option("--format <format>", "markdown or mermaid", { default: "markdown" })
    .option(
      "--out <file>",
      "Write a .md, .mmd or .mermaid file (default: stdout)",
    )
    .action(async (options) => {
      const config = await loadConfig(options.config);
      if (options.format !== "markdown" && options.format !== "mermaid")
        throw new Error("Schema document format must be markdown or mermaid");
      const mermaid = options.format === "mermaid";
      const document = mermaid
        ? generateErDiagram(config)
        : generateSchemaDoc(config);
      if (options.out === undefined) {
        process.stdout.write(document);
        return;
      }
      const output = path.resolve(options.out);
      if (mermaid && !/\.(mmd|mermaid)$/i.test(output))
        throw new Error("Mermaid diagram output must end in .mmd or .mermaid");
      if (!mermaid && !/\.md$/i.test(output))
        throw new Error("Schema document output must end in .md");
      const parent = await canonicalPath(path.dirname(output));
      const history = await canonicalPath(config.outDir);
      const target = path.join(parent, path.basename(output));
      if (target === history || target.startsWith(history + path.sep))
        throw new Error(
          "Schema document output must be outside the migration history directory",
        );
      await mkdir(parent, { recursive: true });
      const temporary = path.join(parent, `.kataori-doc-${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, document, { flag: "wx" });
        await rename(temporary, target);
      } finally {
        await rm(temporary, { force: true });
      }
    });
  cli
    .command(
      "scaffold-entities",
      "Generate editable Entity definitions from migration tables",
    )
    .option(
      "--schema <file>",
      "Module exporting the configured tables (default: config module)",
    )
    .option(
      "--out <dir>",
      "Output directory relative to the working directory",
      { default: "entities" },
    )
    .action(async (options) => {
      for (const message of await scaffoldEntities(
        options.config,
        options.schema,
        options.out,
      ))
        console.log(message);
    });
  registerDatabaseCommands(cli, async (action, options) =>
    runDatabaseCommand(await loadConfig(options.config), action),
  );
  cli
    .command(
      "build",
      "Bundle generated migrations and their runtime into one JS file",
    )
    .option("--out <file>", "Output .cjs or .mjs file", {
      default: "migration.cjs",
    })
    .action(async (options) =>
      console.log(
        `Built ${await buildMigrationBundle(options.config, options.out)}`,
      ),
    );
  cli.help();
  cli.parse(process.argv, { run: false });
  if (!cli.matchedCommand) {
    if (cli.args.length) throw new Error(`Unknown command: ${cli.args[0]}`);
    if (!cli.options.help) cli.outputHelp();
    return;
  }
  await cli.runMatchedCommand();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
