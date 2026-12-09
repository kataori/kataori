import { randomUUID } from "node:crypto";
import { MysqlClient } from "@kataori/db/mysql";
import { createQueryRunner, type QueryRunner } from "@kataori/entity";
import { type PlaygroundContext, parseContext } from "./context.js";
import { entities } from "./entities.js";
import { seed } from "./seed.js";

export type PlaygroundRunner = QueryRunner<typeof entities, PlaygroundContext>;

/** Each run owns a separate database, including its tables and seed data. */
export async function withPlayground<Result>(
  run: (runner: PlaygroundRunner, client: MysqlClient) => Promise<Result>,
): Promise<Result | undefined> {
  const settings = {
    host: process.env.PLAYGROUND_DB_HOST ?? process.env.DB_HOST ?? "127.0.0.1",
    port: Number(process.env.PLAYGROUND_DB_PORT ?? process.env.DB_PORT ?? 3308),
    user: process.env.PLAYGROUND_DB_USER ?? process.env.DB_USER ?? "root",
    password:
      process.env.PLAYGROUND_DB_PASSWORD ?? process.env.DB_PASSWORD ?? "",
  };
  // DATABASE / application configuration is deliberately not used here.
  const database = `kataori_play_${randomUUID().replaceAll("-", "")}`;
  const admin = new MysqlClient(settings);
  const client = new MysqlClient({ ...settings, database }, (sql) => {
    if (process.env.PLAYGROUND_SQL === "1") console.log(`[SQL] ${sql}`);
  });
  let stopping = false;
  let cleanup: Promise<void> | undefined;
  const created = admin.rawCommand(
    `CREATE DATABASE ${admin.sql.escapeId(database)}`,
  );
  const close = () => {
    cleanup ??= (async () => {
      // Wait for creation before removing the database, even during shutdown.
      try {
        await created;
      } catch {
        return;
      }
      await admin.rawCommand(
        `DROP DATABASE IF EXISTS ${admin.sql.escapeId(database)}`,
      );
    })();
    return cleanup;
  };
  const stop = (code: number) => {
    stopping = true;
    void close().then(
      () => process.exit(code),
      (error: unknown) => {
        console.error(error);
        process.exit(1);
      },
    );
  };
  const interrupt = () => stop(130);
  const terminate = () => stop(143);
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  try {
    await created;
    await seed(client, () => stopping);
    if (stopping) return;
    return await run(
      createQueryRunner(entities, { client, context: parseContext }),
      client,
    );
  } finally {
    try {
      await close();
    } finally {
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", terminate);
    }
  }
}
