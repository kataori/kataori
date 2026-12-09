import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// Keep clock-dependent tests deterministic across developer machines and CI.
process.env.TZ = "UTC";

export default defineConfig({
  envDir: false,
  resolve: {
    alias: [
      ...["db", "entity", "migration"].map((name) => ({
        find: new RegExp(`^@kataori/${name}$`),
        replacement: resolve(`packages/${name}/src/index.ts`),
      })),
      {
        find: /^@kataori\/db\/internal\/(.*)$/,
        replacement: resolve("packages/db/src/$1.ts"),
      },
      {
        find: /^@kataori\/db\/(mysql|postgres|graphql|schema|testing)$/,
        replacement: resolve("packages/db/src/$1.ts"),
      },
    ],
  },
  test: {
    environment: "node",
    globals: true,
    clearMocks: true,
    restoreMocks: true,
    maxWorkers: 4,
    include: [
      "packages/*/src/**/*.{spec,test}.{ts,tsx,js}",
    ],
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts"],
      exclude: ["**/*.test.ts"],
      reporter: ["text-summary", "lcov", "json-summary"],
    },
  },
});
