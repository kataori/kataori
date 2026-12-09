import { test } from "node:test";
import { verifyPreparedStatements } from "../shared/prepared-statement-cases.js";

test(
  "PostgreSQL binds values, preserves types, and handles transaction failures",
  { timeout: 60000 },
  () => verifyPreparedStatements("postgres"),
);
