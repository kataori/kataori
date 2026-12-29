// Child server used by the cross-process integration test. Session is a fixed test fixture.

import { createServer } from "node:http";
import { MysqlPoolClient } from "@kataori/db/mysql";
import { PostgresClient } from "@kataori/db/postgres";
import { createYoga } from "graphql-yoga";
import { projectAccessSchema } from "../../../examples/playground/project-access.js";
import { createProjectEvents } from "../../../examples/playground/project-events.js";
import {
  mysqlTestPort,
  postgresTestPort,
} from "../../helpers/databasePorts.js";

export function projectTestClient(dialect: string, database?: string) {
  return dialect === "postgres"
    ? new PostgresClient({
        host: process.env.TEST_PG_HOST ?? "127.0.0.1",
        port: postgresTestPort,
        user: process.env.TEST_PG_USER ?? "postgres",
        password: process.env.TEST_PG_PASSWORD ?? "",
        database: database ?? "postgres",
      })
    : new MysqlPoolClient({
        host: process.env.TEST_DB_HOST ?? "127.0.0.1",
        port: mysqlTestPort,
        user: process.env.TEST_DB_USER ?? "root",
        password: process.env.TEST_DB_PASSWORD ?? "",
        database,
      });
}

async function main() {
  const database = process.env.PROJECT_TEST_DATABASE;
  if (!database) throw new Error("Project test database required");
  const client = projectTestClient(process.env.PROJECT_TEST_DIALECT!, database);
  const redis = {
    url: process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379",
    channel: database,
  };
  const events = createProjectEvents(
    process.env.PROJECT_DELIVERY === "outbox"
      ? { ...redis, delivery: "outbox", db: client }
      : redis,
  );
  const yoga = createYoga({
    schema: projectAccessSchema(client, events),
    context: () => ({ tenantId: 1, userId: 7, role: "editor" }),
  });
  const server = createServer(yoga);
  server.listen(
    Number(process.env.PROJECT_LISTEN_PORT ?? 0),
    "127.0.0.1",
    () => {
      const address = server.address();
      if (address && typeof address !== "string")
        console.log(
          "Server ready at http://127.0.0.1:" + address.port + "/graphql",
        );
    },
  );
  process.once("SIGTERM", async () => {
    server.close();
    await events.close();
    server.closeAllConnections();
    await client.release();
  });
}
if (process.send && process.env.PROJECT_TEST_DATABASE) await main();
