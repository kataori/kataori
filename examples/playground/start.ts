import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// Type-check with the same workspace TypeScript version as the editor before connecting to the database.
const require = createRequire(import.meta.url);
console.log("型チェック中...");
const checked = spawnSync(
  process.execPath,
  [
    require.resolve("typescript/bin/tsc"),
    "--project",
    fileURLToPath(new URL("./tsconfig.json", import.meta.url)),
    "--pretty",
    process.stdout.isTTY ? "true" : "false",
  ],
  { stdio: "inherit" },
);
if (checked.error) throw checked.error;
if (checked.status !== 0) {
  console.error("型エラーのため実行を中止しました。修正して保存してください。");
  process.exitCode = checked.status ?? 1;
} else {
  console.log("型チェックOK。Playgroundを実行します。\n");
  try {
    await import("./run.js");
  } catch (error) {
    console.error("Playgroundの実行に失敗しました。", error);
    process.exitCode = 1;
  }
}
