import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";

const require = createRequire(import.meta.url);

test("playground watch blocks execution on type errors and resumes after saving a fix", {
  timeout: 40_000,
}, async () => {
  // Isolate edits: this test never changes the user's run.ts or touches a DB.
  const dir = mkdtempSync(join(tmpdir(), "kataori-playground-launcher-"));
  const marker = join(dir, "executed.txt");
  const script = join(dir, "run.ts");
  const content = (valid: boolean) => `
import { writeFileSync } from "node:fs";
const title: string = ${valid ? '"ok"' : "42"};
writeFileSync(${JSON.stringify(marker)}, title);
`;
  let child: ReturnType<typeof spawn> | undefined;
  let output = "";
  let childError: Error | undefined;
  try {
    copyFileSync("examples/playground/start.ts", join(dir, "start.ts"));
    symlinkSync(resolve("node_modules"), join(dir, "node_modules"), "junction");
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ type: "module" }),
    );
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "es2022",
          module: "nodenext",
          moduleResolution: "nodenext",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: ["node"],
        },
        include: ["*.ts"],
      }),
    );
    writeFileSync(script, content(false));
    child = spawn(
      process.execPath,
      [
        require.resolve("tsx/cli"),
        "watch",
        "--clear-screen=false",
        "--include",
        join(dir, "*.ts"),
        join(dir, "start.ts"),
      ],
      { cwd: dir, stdio: ["ignore", "pipe", "pipe"] },
    );
    child.on("error", (error) => {
      childError = error;
    });
    child.stdout!.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    const waitFor = async (predicate: () => boolean) => {
      const deadline = Date.now() + 15_000;
      while (!predicate()) {
        if (childError) throw childError;
        if (child?.exitCode !== null || Date.now() > deadline)
          throw new Error(`Playground did not reach expected state: ${output}`);
        await setTimeout(50);
      }
    };
    await waitFor(() => output.includes("型エラーのため実行を中止"));
    assert.match(output, /TS2322/);
    assert.equal(existsSync(marker), false);
    writeFileSync(script, content(true));
    await waitFor(() => existsSync(marker));
    assert.match(output, /型チェックOK/);
    rmSync(marker);
    writeFileSync(script, content(false));
    await waitFor(() => output.split("型エラーのため実行を中止").length === 3);
    assert.equal(existsSync(marker), false);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      const force = globalThis.setTimeout(() => child?.kill("SIGKILL"), 5_000);
      try {
        await exited;
      } finally {
        clearTimeout(force);
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
