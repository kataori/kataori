import type { MigrationEntry } from "../history.js";
import { validateLedger } from "./ledger.js";

const entries: MigrationEntry[] = ["000001_init", "000002_next"].map(
  (name) => ({
    name,
    checksum: name,
    sql: "SELECT 1",
    snapshot: { version: 1, dialect: "mysql", tables: [] },
  }),
);
test("database history must be an unchanged prefix of local history", () => {
  const first = {
    name: entries[0].name,
    checksum: entries[0].checksum,
    status: "applied" as const,
  };
  expect(() => validateLedger(entries, [first])).not.toThrow();
  expect(() =>
    validateLedger(entries, [{ ...first, checksum: "changed" }]),
  ).toThrow("checksum");
  expect(() => validateLedger(entries.slice(1), [first])).toThrow("differs");
  expect(() =>
    validateLedger(entries, [
      { ...first, status: "running" },
      {
        name: entries[1].name,
        checksum: entries[1].checksum,
        status: "applied",
      },
    ]),
  ).toThrow("Incomplete");
});
