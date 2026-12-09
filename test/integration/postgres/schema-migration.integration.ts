import { test } from "node:test";
import { verifySchemaMigration } from "../shared/schema-migration-cases.js";

test(
  "PostgreSQL executes generated schema diffs and exposes typed Entity values",
  { timeout: 60000 },
  () => verifySchemaMigration("postgres"),
);
