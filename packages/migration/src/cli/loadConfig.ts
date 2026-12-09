import { randomUUID } from "node:crypto";
import { access, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { validateConfig } from "../config.js";

export const defaultConfigName = "kataori-migration.config.ts";
const extensions = ["ts", "mts", "cts", "js", "mjs", "cjs"];

export async function configPath(file?: string): Promise<string> {
  if (file) return path.resolve(file);
  const found: string[] = [];
  for (const extension of extensions) {
    const candidate = path.resolve(`kataori-migration.config.${extension}`);
    try {
      await access(candidate);
      found.push(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (!found.length)
    throw new Error(
      "No migration config found. Run kataori-migration init or pass --config <file>.",
    );
  if (found.length > 1)
    throw new Error("Multiple migration configs found. Pass --config <file>.");
  return found[0];
}

async function importConfig(filename: string, schemaFile?: string) {
  if (!extensions.includes(path.extname(filename).slice(1)))
    throw new Error("Migration config must be a TS or JS module");
  // A sibling module resolves external dependencies from the user's project.
  const temporary = path.join(
    path.dirname(filename),
    `.kataori-migration-${randomUUID()}.mjs`,
  );
  await readFile(filename); // Report a missing config before invoking the compiler.
  const result = await build({
    ...(schemaFile
      ? {
          stdin: {
            contents: `export { default } from ${JSON.stringify(filename)}; export * as tableExports from ${JSON.stringify(schemaFile)};`,
            resolveDir: path.dirname(filename),
          },
        }
      : { entryPoints: [filename] }),
    bundle: true,
    packages: "external",
    platform: "node",
    target: "node22",
    format: "esm",
    write: false,
    logLevel: "silent",
    banner: {
      js: 'import { createRequire as __kataoriCreateRequire } from "node:module"; const require = __kataoriCreateRequire(import.meta.url);',
    },
  });
  await writeFile(temporary, result.outputFiles[0].text, { flag: "wx" });
  try {
    return await import(pathToFileURL(temporary).href);
  } finally {
    await unlink(temporary);
  }
}

function resolveConfig(filename: string, value: unknown) {
  const config = validateConfig(value);
  return {
    ...config,
    outDir: path.resolve(path.dirname(filename), config.outDir ?? "migrations"),
  };
}
export async function loadConfig(file?: string) {
  const filename = await configPath(file);
  return resolveConfig(filename, (await importConfig(filename)).default);
}

/** Bundle the config and optional schema together so re-exports retain table identity. */
export async function loadEntitySource(file?: string, schemaFile?: string) {
  const filename = await configPath(file);
  const source = schemaFile ? path.resolve(schemaFile) : filename;
  if (!extensions.includes(path.extname(source).slice(1)))
    throw new Error("Entity table source must be a TS or JS module");
  const module = await importConfig(filename, source);
  return {
    filename,
    source,
    config: resolveConfig(filename, module.default),
    tableExports: module.tableExports as Record<string, unknown>,
  };
}
