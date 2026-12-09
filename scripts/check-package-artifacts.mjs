import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const root = path.resolve(process.argv[2] ?? ".");
const manifest = JSON.parse(
  readFileSync(path.join(root, "package.json"), "utf8"),
);
const fail = (message) => `${manifest.name}: ${message}`;
const dist = path.join(root, "dist");
const files = readdirSync(dist, { recursive: true }).map(
  (file) => `dist/${file.replaceAll(path.sep, "/")}`,
);
assert.ok(
  manifest.files?.includes("dist"),
  fail("dist must be included in package files"),
);

function checkFile(target, distributed = true, allowEmpty = false) {
  const absolute = path.resolve(root, target);
  assert.ok(
    absolute.startsWith(root + path.sep),
    fail(`entry escapes package: ${target}`),
  );
  if (distributed)
    assert.ok(
      absolute.startsWith(dist + path.sep),
      fail(`entry is outside dist: ${target}`),
    );
  const stat = statSync(absolute);
  assert.ok(
    stat.isFile() && (allowEmpty || stat.size > 0),
    fail(`missing or empty artifact: ${target}`),
  );
}

function declaration(target) {
  if (target.endsWith(".mjs")) return target.slice(0, -4) + ".d.mts";
  if (target.endsWith(".cjs")) return target.slice(0, -4) + ".d.cts";
  if (target.endsWith(".js")) return target.slice(0, -3) + ".d.ts";
}

function checkTarget(target) {
  if (!target.includes("*")) {
    checkFile(target);
    const types = declaration(target);
    if (types) checkFile(types);
    return;
  }
  // Wildcard exports also expose bundler chunks, whose declaration names can differ.
  // Check that the runtime and declaration patterns both have distribution entries.
  const patterns = [target, declaration(target)].filter(Boolean);
  for (const pattern of patterns) {
    const regex = new RegExp(
      `^${pattern
        .replace(/^\.\//, "")
        .split("*")
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*")}$`,
    );
    const matches = files.filter((file) => regex.test(file));
    assert.ok(
      matches.length > 0,
      fail(`export pattern has no artifacts: ${pattern}`),
    );
    // Type-only internal modules legitimately emit empty JavaScript files.
    for (const match of matches) checkFile(match, true, true);
  }
}

function checkExports(value) {
  if (typeof value === "string") checkTarget(value);
  else if (value && typeof value === "object")
    Object.values(value).forEach(checkExports);
}

assert.ok(
  manifest.main && manifest.types && manifest.exports,
  fail("main, types and exports are required"),
);
checkTarget(manifest.main);
checkFile(manifest.types);
checkExports(manifest.exports);
for (const file of ["README.md", "LICENSE"]) checkFile(file, false);
const bins =
  typeof manifest.bin === "string"
    ? [manifest.bin]
    : Object.values(manifest.bin ?? {});
for (const bin of bins) {
  checkFile(bin);
  assert.ok(
    readFileSync(path.join(root, bin), "utf8").startsWith("#!"),
    fail(`CLI is missing a shebang: ${bin}`),
  );
}
console.log(
  `${manifest.name}: package entries, declarations, CLI and notices verified`,
);
