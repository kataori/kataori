import { test } from "node:test";
import { verifySchemaMigration } from "../shared/schema-migration-cases.js";

test(
  "MySQL executes generated schema diffs and exposes typed Entity values",
  { timeout: 60000 },
  () => verifySchemaMigration("mysql"),
);
