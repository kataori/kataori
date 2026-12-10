import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { verifyEntityScaffold } from "./entity-scaffold-cases.js";

/** Run against the extracted package, outside the repository. */
export function verifyMigrationCli(scratch: string) {
  const project = path.join(scratch, "cli-project");
  mkdirSync(project);
  const packageDir = path.join(scratch, "node_modules/@kataori/migration");
  const manifest = JSON.parse(
    readFileSync(path.join(packageDir, "package.json"), "utf8"),
  );
  assert.equal(typeof manifest.bin?.kataori, "string");
  const cli = path.join(packageDir, manifest.bin.kataori);
  function run(args: string[], status = 0, cwd = project) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd,
      encoding: "utf8",
    });
    assert.equal(
      result.status,
      status,
      `${args.join(" ")}\n${result.stdout}\n${result.stderr}\n${result.error ?? ""}`,
    );
    return result.stdout + result.stderr;
  }
  verifyEntityScaffold(project, run);
  assert.match(run(["status", "--help"]), /--check/);
  assert.match(run(["baseline", "--help"]), /--dry-run/);
  const help = run(["--help"]);
  assert.match(help, /\$ kataori <command>/);
  assert.match(help, /generate <name>/);
  assert.match(help, /dump-schema/);
  assert.doesNotMatch(help, /dump-db/);
  assert.match(run(["dump-schema", "--help"]), /--out <file>/);
  assert.match(run(["dump-db"], 1), /Unknown command: dump-db/);
  assert.match(run(["unknown"], 1), /Unknown command/);
  assert.match(run(["check"], 1), /No migration config/);
  assert.match(run(["generate"], 1), /missing required args/i);
  assert.match(run(["init", "--dialect", "postgres"]), /Created/);
  const config = path.join(project, "kataori-migration.config.ts");
  const original = readFileSync(config, "utf8");
  assert.match(run(["init"], 1), /EEXIST/);
  assert.equal(readFileSync(config, "utf8"), original);
  assert.match(run(["dump-schema"], 1), /Configure connect/);
  assert.match(
    run(["dump-schema", "--out", "migrations/export.ts"], 1),
    /outside the migration history/,
  );
  assert.match(
    run(["dump-schema", "--out", "schema.json"], 1),
    /must end in .ts/,
  );
  const connectionDir = path.join(project, "connection");
  mkdirSync(connectionDir);
  const dumpConfig = path.join(connectionDir, "dump.config.ts");
  writeFileSync(
    dumpConfig,
    `export default {dialect:"mysql",tables:[],connect:()=>({
    dialect:"mysql",release:async()=>{},withTransaction:async run=>run({dialect:"mysql",rawQuery:async()=>[]})
  })};`,
  );
  const dumped = run(["dump-schema", "-c", dumpConfig]);
  assert.match(dumped, /export const tables/);
  run(["dump-schema", "-c", dumpConfig, "--out", "db/schema.ts"]);
  assert.equal(
    readFileSync(path.join(project, "db/schema.ts"), "utf8"),
    dumped,
  );
  const existingFile = path.join(project, "db/schema.ts");
  const edited = "// Application-specific schema\n" + dumped;
  writeFileSync(existingFile, edited);
  assert.match(
    run(["dump-schema", "-c", dumpConfig, "--out", "db/schema.ts"], 1),
    /EEXIST/,
  );
  assert.equal(readFileSync(existingFile, "utf8"), edited);
  assert.deepEqual(readdirSync(path.dirname(existingFile)), ["schema.ts"]);
  assert.match(run(["migrate"], 1), /Configure connect/);
  assert.match(run(["status"], 1), /Configure connect/);
  assert.match(run(["resolve", "000001_init"], 1), /Choose exactly one/);
  assert.match(run(["check"], 1), /Pending schema changes/);
  assert.match(run(["generate", "init", "--dry-run"]), /CREATE TABLE/);
  const doc = run(["doc"]);
  assert.match(doc, /## `users`/);
  assert.match(doc, /\| `id` \| `UUID`/);
  assert.match(
    run(["doc", "--out", "migrations/schema.md"], 1),
    /outside the migration history/,
  );
  run(["doc", "--out", "docs/schema.md", "--config", config]);
  assert.equal(readFileSync(path.join(project, "docs/schema.md"), "utf8"), doc);
  assert.ok(!existsSync(path.join(project, "migrations")));
  assert.match(run(["generate", "init"]), /000001_init/);
  assert.match(
    run(["baseline", "000001_init", "--dry-run"], 1),
    /Configure connect/,
  );
  assert.match(run(["check"]), /No schema changes/);
  assert.match(run(["generate", "unchanged"]), /No schema changes/);
  const output = path.join(project, "migrations");
  assert.deepEqual(readdirSync(output), ["000001_init"]);
  assert.match(
    readFileSync(path.join(output, "000001_init/migration.sql"), "utf8"),
    /UUID NOT NULL/,
  );
  const firstSnapshot = readFileSync(
    path.join(output, "000001_init/snapshot.json"),
    "utf8",
  );
  writeFileSync(config, original.replace("varchar(100)", "varchar(200)"));
  assert.match(run(["check"], 1), /Pending schema changes/);
  const nested = path.join(project, "nested");
  mkdirSync(nested);
  const widened = run(
    ["generate", "widen_name", "--config", "../kataori-migration.config.ts"],
    0,
    nested,
  );
  assert.match(widened, /000002_widen_name/);
  assert.match(widened, /Warning: Changing type/);
  assert.ok(!existsSync(path.join(nested, "migrations")));
  assert.equal(
    readFileSync(path.join(output, "000001_init/snapshot.json"), "utf8"),
    firstSnapshot,
  );
  assert.match(run(["check"]), /No schema changes/);
  assert.match(run(["check", "--unknown"], 1), /Unknown option/);
  assert.match(run(["generate", "../escape"], 1), /Migration name/);

  // Relative TypeScript imports work even with .js specifiers, and output is config-relative.
  writeFileSync(
    path.join(nested, "schema.ts"),
    'import {column,table} from "@kataori/db/schema"; export const things=table("things",{id:column.integer().comment("識別子")},{comment:"備品の一覧"});',
  );
  const custom = path.join(nested, "custom.config.mts");
  writeFileSync(
    custom,
    'import {defineMigrationConfig} from "@kataori/migration"; import {things} from "./schema.js"; export default defineMigrationConfig({dialect:"mysql",tables:[things],outDir:"./custom-history",connect(){throw Error("unexpected database access")}});',
  );
  const diagram = run(["doc", "--format", "mermaid", "-c", custom]);
  assert.match(diagram, /^erDiagram\n/);
  assert.match(diagram, /"things" \{\s+integer id/);
  for (const extension of ["mmd", "mermaid"]) {
    const target = "docs/schema." + extension;
    run(["doc", "--format", "mermaid", "--out", target, "-c", custom]);
    assert.equal(readFileSync(path.join(project, target), "utf8"), diagram);
  }
  assert.match(
    run(["doc", "--format", "mermaid", "--out", "migrations/er.mmd"], 1),
    /outside the migration history/,
  );
  assert.match(
    run(["doc", "--format", "mermaid", "--out", "er.md"], 1),
    /must end in/,
  );
  assert.match(run(["doc", "--format", "png"], 1), /markdown or mermaid/);
  const customDoc = run(["doc", "-c", custom]);
  assert.match(customDoc, /備品の一覧/);
  assert.match(customDoc, /識別子/);
  assert.match(run(["generate", "custom", "-c", custom]), /000001_custom/);
  assert.match(run(["check", "-c", custom]), /No schema changes/);
  assert.ok(
    existsSync(path.join(nested, "custom-history/000001_custom/migration.sql")),
  );

  const cjs = path.join(nested, "commonjs.config.cjs");
  writeFileSync(
    cjs,
    'const {column,table}=require("@kataori/db/schema"); module.exports={dialect:"mysql",tables:[table("things",{id:column.integer()})],outDir:"./custom-history"};',
  );
  assert.match(run(["check", "-c", cjs]), /No schema changes/);
  writeFileSync(
    path.join(project, "kataori-migration.config.mjs"),
    "export default {};",
  );
  assert.match(run(["check"], 1), /Multiple migration configs/);
  const broken = path.join(nested, "broken.ts");
  writeFileSync(
    broken,
    'throw new Error("config execution failed"); export default {};',
  );
  assert.match(run(["check", "-c", broken], 1), /config execution failed/);
  writeFileSync(
    broken,
    'export default {dialect:"mysql",tables:[],outdir:"typo"};',
  );
  assert.match(
    run(["check", "-c", broken], 1),
    /Unknown migration config option/,
  );
  assert.ok(
    !readdirSync(project).some((name) =>
      name.startsWith(".kataori-migration-"),
    ),
  );
  assert.ok(
    !readdirSync(nested).some((name) => name.startsWith(".kataori-migration-")),
  );
}
