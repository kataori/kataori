import { test } from "node:test";
import {
  verifyManagedCancellation,
  verifyManagedDeadlock,
  verifyManagedLockTimeout,
  verifyManagedTransactions,
} from "../shared/managed-transaction-cases.js";

test(
  "PostgreSQL managed transactions commit, roll back, and isolate discarded sessions",
  { timeout: 60000 },
  () => verifyManagedTransactions("postgres"),
);
test(
  "PostgreSQL managed transactions stop queued writes after a real deadlock",
  { timeout: 30000 },
  () => verifyManagedDeadlock("postgres"),
);
test(
  "PostgreSQL managed transactions roll back earlier writes after a swallowed lock timeout",
  { timeout: 30000 },
  () => verifyManagedLockTimeout("postgres"),
);

test(
  "PostgreSQL managed cancellation cleans up waiting and active sessions and reports uncertain commits",
  { timeout: 30000 },
  () => verifyManagedCancellation("postgres"),
);
