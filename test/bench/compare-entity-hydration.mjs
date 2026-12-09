import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const bundles = process.argv.slice(2);
assert.ok(bundles.length >= 2, "Pass at least two compiled benchmark files");
const repeats = 3;
for (const [scenario, mode] of [
  ["small", "hydrate"],
  ["small", "full"],
  ["wide", "hydrate"],
  ["wide", "full"],
  ["mixed", "hydrate"],
  ["custom", "hydrate"],
  ["to-one", "hydrate"],
  ["composite", "hydrate"],
]) {
  let expected;
  for (let trial = 0; trial < repeats; trial++) {
    const start = trial % bundles.length;
    for (let i = 0; i < bundles.length; i++) {
      const bundle = bundles[(start + i) % bundles.length];
      const output = execFileSync(
        process.execPath,
        ["--expose-gc", bundle, scenario, mode],
        { encoding: "utf8" },
      );
      const sample = JSON.parse(output);
      const fingerprint = [sample.sqlHash, sample.resultHash];
      expected ??= fingerprint;
      assert.deepEqual(
        fingerprint,
        expected,
        "SQL or result changed: " + bundle + " " + scenario,
      );
      console.log(JSON.stringify({ bundle, trial, ...sample }));
    }
  }
}
