import { test } from "node:test";
import { verifyV2Relations } from "../shared/v2-relation-cases.js";

test(
  "PostgreSQL v2 related fields resolve, aggregate and hydrate nested results",
  { timeout: 60000 },
  () => verifyV2Relations("postgres"),
);
