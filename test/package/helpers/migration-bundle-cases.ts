import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export function verifyMigrationBundle(scratch: string) {
  const source = path.join(scratch, "bundle-source");
  const deploy = mkdtempSync(path.join(tmpdir(), "kataori-bundle offline #-"));
  mkdirSync(source);
  const cli = path.join(
    scratch,
    "node_modules/@kataori/migration/dist/cli/index.mjs",
  );
  const config = `import { PostgresClient } from "@kataori/db/postgres";
import { column, table } from "@kataori/db/schema";
if (process.env.FAIL_CONFIG_IMPORT) throw Error("config must not execute for help/list");
const marker = process.env.BUNDLE_MARKER;
export default {
 dialect: process.env.RUNTIME_DIALECT || "postgres",
 tables: [table("records", {id:column.uuidv7()}, {primaryKey:["id"]})],
 connect: () => {
  if(process.env.BUILD_GUARD) throw Error("connect must not run during build");
  const client=new PostgresClient({});
  client.transaction=async()=>{throw Error("runtime factory: "+marker);};
  return client;
 }
};`;
  const configFile = path.join(source, "kataori-migration.config.mjs");
  writeFileSync(configFile, config);
  function invoke(
    file: string,
    args: string[],
    cwd: string,
    status = 0,
    env: Record<string, string> = {},
  ) {
    const result = spawnSync(process.execPath, [file, ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, NODE_OPTIONS: "", NODE_PATH: "", ...env },
      timeout: 20000,
    });
    assert.equal(
      result.status,
      status,
      `${args.join(" ")}\n${result.stdout}\n${result.stderr}`,
    );
    return result.stdout + result.stderr;
  }
  const run = (args: string[], status = 0) =>
    invoke(cli, args, source, status, {
      BUILD_GUARD: "1",
      BUNDLE_MARKER: "BUILD_ENV_MUST_NOT_BE_EMBEDDED",
    });
  try {
    assert.match(run(["build"], 1), /No generated migrations/);
    run(["generate", "init"]);
    assert.match(run(["build", "--out", "plain.js"], 1), /cjs or .mjs/);
    assert.match(
      run(["build", "--out", "migrations/invalid.cjs"], 1),
      /outside/,
    );
    assert.match(run(["build", "--out", configFile], 1), /overlaps/);
    assert.equal(readFileSync(configFile, "utf8"), config);
    // Symlinked paths cannot bypass source/history collision checks.
    const sourceAlias = path.join(source, "alias.mjs");
    symlinkSync(configFile, sourceAlias);
    assert.match(run(["build", "--out", sourceAlias], 1), /overlaps/);
    const historyAlias = path.join(source, "history-alias");
    symlinkSync(path.join(source, "migrations"), historyAlias);
    assert.match(
      run(["build", "--out", "history-alias/invalid.cjs"], 1),
      /outside/,
    );
    for (const extension of ["cjs", "mjs"]) {
      run(["build", "--out", "migration." + extension]);
      const artifact = path.join(source, "migration." + extension);
      const original = readFileSync(artifact, "utf8");
      assert.ok(!original.includes("BUILD_ENV_MUST_NOT_BE_EMBEDDED"));
      assert.ok(!original.includes("esbuild/lib/main"));
      assert.ok(original.startsWith("#!/usr/bin/env node"));
      copyFileSync(artifact, path.join(deploy, "migration." + extension));
      writeFileSync(configFile, "export default !!!;");
      run(["build", "--out", artifact], 1);
      assert.equal(readFileSync(artifact, "utf8"), original);
      writeFileSync(configFile, config);
    }
    rmSync(source, { recursive: true, force: true });
    for (const extension of ["cjs", "mjs"]) {
      const file = path.join(deploy, "migration." + extension);
      for (const args of [["--help"], ["migrate", "--help"], ["list"]])
        invoke(file, args, deploy, 0, { FAIL_CONFIG_IMPORT: "1" });
      assert.match(invoke(file, ["list"], deploy), /000001_init/);
      assert.match(
        invoke(file, ["migrate"], deploy, 1, { BUNDLE_MARKER: "DEPLOY_VALUE" }),
        /runtime factory: DEPLOY_VALUE/,
      );
      assert.match(
        invoke(file, ["status"], deploy, 1, { RUNTIME_DIALECT: "mysql" }),
        /Runtime dialect/,
      );
      assert.match(
        invoke(file, ["status", "--config", "missing"], deploy, 1),
        /Unknown option/,
      );
      assert.match(
        invoke(file, ["resolve", "000001_init"], deploy, 1),
        /Choose exactly one/,
      );
      assert.match(invoke(file, ["unknown"], deploy, 1), /Unknown command/);
    }
  } finally {
    rmSync(deploy, { recursive: true, force: true });
  }
}
