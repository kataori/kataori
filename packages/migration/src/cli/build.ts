import { randomUUID } from "node:crypto";
import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build, type Plugin } from "esbuild";
import { readMigrationHistory } from "../history.js";
import { canonicalPath } from "./canonicalPath.js";
import { configPath, loadConfig } from "./loadConfig.js";

/** Snapshot generated history and bundle source code; never call the connection factory. */
export async function buildMigrationBundle(
  file?: string,
  output = "migration.cjs",
): Promise<string> {
  if (!/\.(?:cjs|mjs)$/.test(output))
    throw new Error("Migration bundle output must end in .cjs or .mjs");
  const outfile = path.resolve(output);
  const filename = await configPath(file);
  const config = await loadConfig(filename);
  if (!config.connect)
    throw new Error(
      "Configure connect before building an executable migration bundle",
    );
  if (
    outfile === path.resolve(config.outDir) ||
    outfile.startsWith(path.resolve(config.outDir) + path.sep)
  )
    throw new Error(
      "Migration bundle output must be outside the migration history directory",
    );
  const entries = await readMigrationHistory(config.outDir);
  if (!entries.length)
    throw new Error("No generated migrations to bundle. Run generate first.");
  if (entries.some((entry) => entry.snapshot.dialect !== config.dialect))
    throw new Error("Migration history and config use different dialects");
  const projectRequire = createRequire(pathToFileURL(filename));
  const driverName = config.dialect === "mysql" ? "mysql2" : "pg";
  const driver = projectRequire.resolve(
    driverName === "mysql2" ? "mysql2/promise" : driverName,
  );
  const loader = projectRequire.resolve("@kataori/db/internal/loadDriver");
  const loaders = new Set([loader, loader.replace(/\.cjs$/, ".mjs")]);
  const runtime = projectRequire.resolve("@kataori/migration/runner");
  const plugin: Plugin = {
    name: "migration-standalone-driver",
    setup(builder) {
      // @kataori/db deliberately imports optional drivers dynamically. Bind only the selected one.
      builder.onLoad({ filter: /[/\\]loadDriver\.(?:cjs|mjs)$/ }, (args) => {
        if (!loaders.has(args.path)) return;
        return {
          contents: `import driver from ${JSON.stringify(driver)};
export async function loadDriver(name, load) {
  if (load) return load(name === "mysql2" ? "mysql2/promise" : name);
  if (name !== ${JSON.stringify(driverName)}) throw new Error("Database driver differs from migration bundle dialect");
  return driver;
}`,
          loader: "js",
        };
      });
      builder.onResolve({ filter: /^pg-native$/ }, () => ({
        path: "pg-native",
        namespace: "unsupported-native",
      }));
      builder.onLoad({ filter: /.*/, namespace: "unsupported-native" }, () => ({
        contents:
          'throw new Error("pg-native is not supported in migration bundles");',
        loader: "js",
      }));
    },
  };
  const cjs = outfile.endsWith(".cjs");
  const result = await build({
    stdin: {
      contents: `import {runMigrationBundle} from ${JSON.stringify(runtime)};
runMigrationBundle({dialect:${JSON.stringify(config.dialect)},entries:${JSON.stringify(entries)},loadConfig:async()=> (await import(${JSON.stringify(filename)})).default}).catch(error=>{console.error(error instanceof Error ? error.message : String(error));process.exitCode=1;});`,
      resolveDir: path.dirname(filename),
      sourcefile: "migration-bundle-entry.js",
      loader: "js",
    },
    outfile,
    bundle: true,
    platform: "node",
    target: "node22",
    format: cjs ? "cjs" : "esm",
    write: false,
    metafile: true,
    plugins: [plugin],
    legalComments: "inline",
    logLevel: "silent",
    ...(cjs
      ? {
          define: { "import.meta.url": "__kataoriBundleUrl" },
          banner: {
            js: '#!/usr/bin/env node\nconst __kataoriBundleUrl = require("node:url").pathToFileURL(__filename).href;',
          },
        }
      : {
          banner: {
            js: '#!/usr/bin/env node\nimport { createRequire as __kataoriRequire } from "node:module"; const require = __kataoriRequire(import.meta.url);',
          },
        }),
  });
  const external = Object.values(result.metafile.outputs)
    .flatMap((item) => item.imports)
    .filter((item) => item.external && !isBuiltin(item.path));
  if (external.length)
    throw new Error(
      `Migration bundle has external imports: ${external.map((item) => item.path).join(", ")}`,
    );
  if (result.warnings.length)
    throw new Error(
      `Migration bundle warning: ${result.warnings.map((item) => item.text).join("; ")}`,
    );
  const canonicalOutput = await canonicalPath(outfile);
  const canonicalHistory = await realpath(config.outDir);
  if (
    canonicalOutput === canonicalHistory ||
    canonicalOutput.startsWith(canonicalHistory + path.sep)
  )
    throw new Error(
      "Migration bundle output must be outside the migration history directory",
    );
  for (const input of Object.keys(result.metafile.inputs)) {
    const canonicalInput = await canonicalPath(path.resolve(input));
    if (canonicalInput === canonicalOutput || path.resolve(input) === outfile)
      throw new Error("Migration bundle output overlaps a source file");
  }
  if (result.outputFiles.length !== 1)
    throw new Error("Migration bundle must produce exactly one file");
  await mkdir(path.dirname(outfile), { recursive: true });
  const temporary = `${outfile}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, result.outputFiles[0].text, {
      flag: "wx",
      mode: 0o755,
    });
    await rename(temporary, outfile);
  } finally {
    await rm(temporary, { force: true });
  }
  return outfile;
}
