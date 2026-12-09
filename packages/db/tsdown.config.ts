import { readdirSync } from "node:fs";
import { defineConfig } from "tsdown";

const entries = readdirSync("src", { recursive: true }).filter(
  (file) =>
    typeof file === "string" &&
    file.endsWith(".ts") &&
    !file.endsWith(".test.ts"),
) as string[];
export default defineConfig({
  entry: Object.fromEntries(
    entries.map((file) => [file.replace(/\.ts$/, ""), `src/${file}`]),
  ),
  format: ["esm", "cjs"],
  outDir: "dist",
  dts: { resolver: "tsc" },
  deps: {
    dts: {
      alwaysBundle: [
        /^mysql2(?:\/|$)/,
        /^pg(?:-|\/|$)/,
        /^@types\/pg(?:-|\/|$)/,
      ],
    },
  },
  copy: [
    {
      from: "../../node_modules/mysql2/License",
      to: "dist/licenses",
      rename: "mysql2.txt",
    },
    {
      from: "../../node_modules/sql-escaper/LICENSE",
      to: "dist/licenses",
      rename: "sql-escaper.txt",
    },
    {
      from: "../../node_modules/@types/pg/LICENSE",
      to: "dist/licenses",
      rename: "types-pg.txt",
    },
    {
      from: "../../node_modules/pg-protocol/LICENSE",
      to: "dist/licenses",
      rename: "pg-protocol.txt",
    },
    {
      from: "../../node_modules/pg-types/README.md",
      to: "dist/licenses",
      rename: "pg-types.md",
    },
  ],
});
