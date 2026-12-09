import { test } from "node:test";
import { verifyMigrationApply } from "../shared/migration-apply-cases.js";

test(
  "PostgreSQL CLI applies migrations atomically on a reserved connection",
  { timeout: 60000 },
  () => verifyMigrationApply("postgres"),
);
