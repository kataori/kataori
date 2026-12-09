import { test } from "node:test";
import { verifyMigrationApply } from "../shared/migration-apply-cases.js";

test(
  "MySQL CLI applies migrations and blocks unsafe retries",
  { timeout: 60000 },
  () => verifyMigrationApply("mysql"),
);
