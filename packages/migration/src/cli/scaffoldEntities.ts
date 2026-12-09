import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { canonicalPath } from "./canonicalPath.js";
import { entityTemplates, generatedHeader } from "./entityTemplates.js";
import { loadEntitySource } from "./loadConfig.js";

function sourceImport(directory: string, filename: string) {
  const relative = path
    .relative(directory, filename)
    .split(path.sep)
    .join("/")
    .replace(/\.(m|c)?ts$/, (_, kind) => "." + (kind ?? "") + "js");
  return relative.startsWith("../") ? relative : "./" + relative;
}

async function existingText(file: string) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

// Publish complete files. link() creates an editable stub only if the name is still free.
async function publish(file: string, contents: string, replace: boolean) {
  const temporary = path.join(
    path.dirname(file),
    ".kataori-entity-" + randomUUID() + ".tmp",
  );
  await writeFile(temporary, contents, { flag: "wx" });
  try {
    if (replace) await rename(temporary, file);
    else await link(temporary, file);
  } catch (error) {
    if (
      !replace &&
      (error as NodeJS.ErrnoException).code === "EEXIST" &&
      (await stat(file)).isFile()
    )
      return false;
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
  return true;
}

export async function scaffoldEntities(
  file: string | undefined,
  schemaFile: string | undefined,
  output: string,
) {
  const { config, source, filename, tableExports } = await loadEntitySource(
    file,
    schemaFile,
  );
  const directory = await canonicalPath(path.resolve(output));
  const history = await canonicalPath(config.outDir);
  if (directory === history || directory.startsWith(history + path.sep))
    throw new Error(
      "Entity output must be outside the migration history directory",
    );
  const plan = entityTemplates(
    config,
    tableExports,
    sourceImport(directory, source),
    source === filename,
  );
  const managed = path.join(directory, "schema.generated.ts");
  const inputs = new Set(
    await Promise.all([filename, source].map(canonicalPath)),
  );
  for (const target of [
    managed,
    ...Array.from(plan.stubs.keys(), (name) => path.join(directory, name)),
  ]) {
    const canonical = await canonicalPath(target);
    if (inputs.has(canonical))
      throw new Error("Entity output overlaps a source file: " + target);
  }
  await mkdir(directory, { recursive: true });
  const lockPath = path.join(directory, ".kataori-entities.lock");
  const lock = await open(lockPath, "wx");
  try {
    const previous = await existingText(managed);
    if (previous !== undefined && !previous.startsWith(generatedHeader + "\n"))
      throw new Error("Refusing to replace an unrecognized file: " + managed);
    const messages = plan.warnings.map((message) => "Warning: " + message);
    if (previous !== plan.generated) {
      const written = await publish(
        managed,
        plan.generated,
        previous !== undefined,
      );
      if (!written)
        throw new Error("Entity output appeared during generation: " + managed);
      messages.push("Generated " + managed);
    }
    for (const [name, text] of plan.stubs) {
      const created = await publish(path.join(directory, name), text, false);
      messages.push((created ? "Created " : "Kept ") + name);
    }
    for (const entry of (await readdir(directory)).sort()) {
      if (/^entity\.[A-Za-z_]\w*\.ts$/.test(entry) && !plan.stubs.has(entry))
        messages.push("Review obsolete Entity file: " + entry);
    }
    return messages;
  } finally {
    await lock.close();
    await rm(lockPath);
  }
}
