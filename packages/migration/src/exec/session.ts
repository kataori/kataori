import type { DBClient, SQLTransaction } from "@kataori/db";

const succeeded = (value: unknown) =>
  value === true || value === 1 || value === 1n || value === "1";

/** The caller must discard this connection to release the session-level lock. */
export async function acquireMigrationLock(
  session: Pick<SQLTransaction, "rawQuery">,
  dialect: DBClient["dialect"],
) {
  const postgres = dialect === "postgres";
  // MySQL allows 64 characters: an 18-character prefix and 46 hash digits.
  const key = postgres
    ? "hashtext('kataori:migration'), hashtext(current_database())"
    : "CONCAT('kataori:migration:', LEFT(SHA2(DATABASE(), 256), 46))";
  const acquire = postgres
    ? `pg_try_advisory_lock(${key})`
    : `GET_LOCK(${key}, 0)`;
  const rows = await session.rawQuery(`SELECT ${acquire} AS acquired`);
  if (!succeeded(rows[0]?.acquired))
    throw new Error(
      "Could not acquire migration lock; another migration may be running",
    );
}

/** Reserve one session for the advisory lock and every migration. Always discard it. */
export async function withSession<T>(
  client: DBClient,
  run: (session: SQLTransaction) => Promise<T>,
): Promise<T> {
  if (!client.supportsTransactionConnectionPolicy)
    throw new Error(
      "Migration client must support transaction connection discard policy",
    );
  const session = await client.transaction({ connection: "discard" });
  const postgres = client.dialect === "postgres";
  let result: T | undefined;
  const errors: unknown[] = [];
  try {
    await acquireMigrationLock(session, client.dialect);
    await session.rawCommand("ROLLBACK");
    if (!postgres) {
      const mode = await session.rawQuery(
        "SELECT @@SESSION.sql_mode AS mode, @@SESSION.autocommit AS autocommit",
      );
      if (!succeeded(mode[0]?.autocommit))
        throw new Error("Migration SQL requires MySQL autocommit=1");
      if (String(mode[0]?.mode).split(",").includes("NO_BACKSLASH_ESCAPES"))
        throw new Error(
          "Migration SQL requires MySQL without NO_BACKSLASH_ESCAPES",
        );
    } else {
      const mode = await session.rawQuery("SHOW standard_conforming_strings");
      if (mode[0]?.standard_conforming_strings !== "on")
        throw new Error(
          "Migration SQL requires standard_conforming_strings=on",
        );
    }
    result = await run(session);
  } catch (error) {
    errors.push(error);
  }
  // Destroying the reserved session also releases locks after lost query responses.
  try {
    await session.discard();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length)
    throw new AggregateError(errors, "Migration and session cleanup failed", {
      cause: errors[0],
    });
  return result as T;
}
