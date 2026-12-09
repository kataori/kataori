import { defineConfig } from "tsdown";
export default defineConfig({
  entry: [
    "src/index.ts",
    "src/testing.ts",
    "src/cli/index.ts",
    "src/runner.ts",
  ],
  format: ["esm", "cjs"],
  outDir: "dist",
  dts: { resolver: "tsc" },
  deps: {
    neverBundle: [/^@kataori\/db(?:\/|$)/],
    dts: { neverBundle: [/^@kataori\/db(?:\/|$)/] },
  },
});
