import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { DBClient } from "@kataori/db";
import { Redis } from "ioredis";
import { EventSource } from "undici";
import { errorCode } from "../../../examples/playground/project-error-code.js";
import type { ProjectState } from "../../../examples/playground/project-events.js";
import { startProjectOutbox } from "../../../examples/playground/project-outbox.js";
import {
  projectStateReceiver,
  watchProject,
} from "../../../examples/playground/project-watch.js";
import { ServerProcess } from "../../helpers/serverProcess.js";
import { seedProjectAccess } from "../shared/project-access-cases.js";
import { projectTestClient } from "../shared/project-instance.js";
import { verifyCompetingOutboxWorkers } from "../shared/project-outbox-cases.js";

async function rename(url: string, name: string, version: number) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      query:
        "mutation($name:String!,$version:Int!){renameProject(id:10,name:$name,expectedVersion:$version){id name version}}",
      variables: { name, version },
    }),
  });
  assert.equal(response.status, 200);
  return response.json() as Promise<{
    data: { renameProject: ProjectState | null };
    errors?: { extensions: { code: string } }[];
  }>;
}

for (const dialect of ["mysql", "postgres"]) {
  test(`project subscriptions across two ${dialect} servers recover after restart`, {
    timeout: 60000,
  }, async () => {
    const database = "kataori_project_" + randomUUID().replaceAll("-", "");
    const admin = projectTestClient(dialect);
    const db = projectTestClient(dialect, database);
    const servers: ServerProcess[] = [];
    const start = (port?: string) => {
      const server = new ServerProcess(
        "test/integration/shared/project-instance.ts",
        {
          PROJECT_TEST_DATABASE: database,
          PROJECT_TEST_DIALECT: dialect,
          PROJECT_LISTEN_PORT: port ?? "0",
        },
      );
      servers.push(server);
      return server;
    };
    let created = false;
    let close: (() => void) | undefined;
    try {
      await admin.rawCommand("CREATE DATABASE " + database);
      created = true;
      await seedProjectAccess(db);
      const a = start();
      const b = start();
      const [writeUrl, readUrl] = await Promise.all([a.ready, b.ready]);
      const rendered = new EventEmitter();
      const states: ProjectState[] = [];
      const errors: string[] = [];
      const receive = projectStateReceiver(10, (state) => {
        states.push(state);
        rendered.emit("state", state);
      });
      const next = () =>
        once(rendered, "state", { signal: AbortSignal.timeout(15000) });
      const initial = next();
      close = watchProject(
        new URL(readUrl),
        10,
        receive,
        (message, details) => {
          errors.push(message);
          rendered.emit(
            "closed",
            details.map((error) => error.extensions?.code),
          );
        },
        (url) => new EventSource(url),
      );
      assert.deepEqual((await initial)[0], {
        id: 10,
        name: "Home",
        version: 1,
      });
      const first = next();
      const saved = await rename(writeUrl, "First", 1);
      assert.deepEqual((await first)[0], saved.data.renameProject);
      const contested = next();
      const edits = await Promise.all([
        rename(writeUrl, "Alpha", 2),
        rename(readUrl, "Beta", 2),
      ]);
      const winner = edits.find((edit) => edit.data.renameProject)?.data
        .renameProject;
      assert.equal(winner?.version, 3);
      assert.equal(
        edits.filter(
          (edit) => edit.errors?.[0].extensions.code === "VERSION_CONFLICT",
        ).length,
        1,
      );
      assert.deepEqual((await contested)[0], winner);

      // Crash the subscribed server. Both changes commit while its process is absent.
      const exited = once(b.child, "exit");
      b.child.kill("SIGKILL");
      await exited;
      assert.equal(
        (await rename(writeUrl, "Offline", 3)).data.renameProject?.version,
        4,
      );
      assert.equal(
        (await rename(writeUrl, "Latest", 4)).data.renameProject?.version,
        5,
      );
      const recovered = next();
      await start(new URL(readUrl).port).ready;
      const latest = { id: 10, name: "Latest", version: 5 };
      assert.deepEqual((await recovered)[0], latest);
      // A delayed mutation response followed by a duplicate subscription event.
      receive(saved.data.renameProject!);
      receive(latest);
      assert.deepEqual(
        states.map((state) => state.version),
        [1, 2, 3, 5],
      );
      // Simulate a missed invalidation, then interrupt only this fixture's Redis subscription.
      // Recovery must snapshot even while the HTTP stream stays connected.
      const redis = new Redis(
        process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379",
      );
      try {
        const list = String(await redis.client("LIST"));
        const subscriber = list
          .split("\n")
          .find(
            (line) =>
              line.split(" ").includes("name=" + database) &&
              line.split(" ").includes("sub=1"),
          );
        const clientId = subscriber?.match(/\bid=(\d+)/)?.[1];
        assert.ok(clientId);
        await db.rawCommand(
          "UPDATE access_projects SET name='After Redis reconnect', version=6 WHERE id=10",
        );
        const refreshed = next();
        await redis.call("CLIENT", "KILL", "ID", clientId);
        assert.deepEqual((await refreshed)[0], {
          id: 10,
          name: "After Redis reconnect",
          version: 6,
        });
      } finally {
        redis.disconnect();
      }
      assert.deepEqual(errors, []);
      await db.rawCommand(
        "DELETE FROM access_members WHERE tenant_id=1 AND project_id=10 AND user_id=7",
      );
      const denied = once(rendered, "closed", {
        signal: AbortSignal.timeout(15000),
      });
      assert.equal(
        (await rename(writeUrl, "Private", 6)).data.renameProject?.version,
        7,
      );
      assert.deepEqual((await denied)[0], [errorCode.FORBIDDEN]);
      assert.equal(states.at(-1)?.version, 6);
    } finally {
      close?.();
      await Promise.all(servers.map((server) => server.stop()));
      await db.release();
      try {
        if (created) await admin.rawCommand("DROP DATABASE " + database);
      } finally {
        await admin.release();
      }
    }
  });
}

// Model a lost publish acknowledgement. The same live worker must retry the
// saved payload; workers for the main channel cannot consume this row.
async function verifyLostAck(db: DBClient, channel: string) {
  const deliveries: ProjectState[] = [];
  const updates = new EventEmitter();
  const project = { id: 20, version: 2, name: "Retry 'unchanged'" };
  const worker = startProjectOutbox(db, channel, async (tenantId, state) => {
    assert.equal(tenantId, 2);
    deliveries.push(state);
    if (deliveries.length === 1)
      throw new Error("Simulated lost publish acknowledgement");
    updates.emit("retry");
  });
  try {
    const retried = once(updates, "retry", {
      signal: AbortSignal.timeout(10000),
    });
    await db.withTransaction((tx) => worker.enqueue(tx, 2, project));
    await retried;
  } finally {
    await worker.stop();
  }
  assert.deepEqual(deliveries, [project, project]);
  assert.equal(
    (await db.rawQuery("SELECT version FROM access_project_outbox")).length,
    0,
  );
}

for (const dialect of ["mysql", "postgres"]) {
  test(`outbox retries committed notifications across ${dialect} instances`, {
    timeout: 60000,
  }, async (t) => {
    const database = "kataori_outbox_" + randomUUID().replaceAll("-", "");
    const admin = projectTestClient(dialect);
    const db = projectTestClient(dialect, database);
    const servers: ServerProcess[] = [];
    const redis = new Redis(
      process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6379",
    );
    const start = (extra: NodeJS.ProcessEnv = {}) => {
      const server = new ServerProcess(
        "test/integration/shared/project-instance.ts",
        {
          PROJECT_TEST_DATABASE: database,
          PROJECT_TEST_DIALECT: dialect,
          PROJECT_DELIVERY: "outbox",
          ...extra,
        },
      );
      servers.push(server);
      return server;
    };
    let created = false;
    let closeWatch: (() => void) | undefined;
    try {
      await admin.rawCommand("CREATE DATABASE " + database);
      created = true;
      await seedProjectAccess(db);
      // Only this producer's broker connection fails. Redis itself stays available.
      const writer = start({ TEST_REDIS_URL: "redis://127.0.0.1:1" });
      const writeUrl = await writer.ready;
      const failed = await rename(writeUrl, "Roll back", 1);
      assert.ok(failed.errors?.length);
      assert.equal(
        Number(
          (
            await db.rawQuery("SELECT version FROM access_projects WHERE id=10")
          )[0].version,
        ),
        1,
      );
      const ddl = await readFile(
        new URL(
          "../../../examples/playground/project-outbox.sql",
          import.meta.url,
        ),
        "utf8",
      );
      for (const sql of ddl.split(";").filter((sql) => sql.trim()))
        await db.rawCommand(sql);
      const received: ProjectState[] = [];
      const updates = new EventEmitter();
      redis.on("message", (_channel, message) => {
        const { tenantId, project } = JSON.parse(message);
        assert.equal(tenantId, 1);
        received.push(project);
        if (project.version === 3) updates.emit("latest");
      });
      await redis.subscribe(database);
      // The subscriber stays connected while the producer cannot publish.
      const reader = await start({ PROJECT_DELIVERY: "direct" }).ready;
      const seen: ProjectState[] = [];
      const initial = once(updates, "snapshot", {
        signal: AbortSignal.timeout(10000),
      });
      closeWatch = watchProject(
        new URL(reader),
        10,
        (state) => {
          seen.push(state);
          updates.emit("snapshot");
        },
        (_message, errors) =>
          updates.emit(
            "watchError",
            errors.map((err) => err.extensions?.code),
          ),
        (url) => new EventSource(url),
      );
      await initial;
      assert.deepEqual(seen, [{ id: 10, name: "Home", version: 1 }]);
      assert.equal(
        (await rename(writeUrl, "Queued", 1)).data.renameProject?.version,
        2,
      );
      assert.equal(
        (await rename(writeUrl, "Stale", 1)).errors?.[0].extensions.code,
        errorCode.VERSION_CONFLICT,
      );
      assert.equal(
        (await rename(writeUrl, "Second", 2)).data.renameProject?.version,
        3,
      );
      assert.equal(
        (await db.rawQuery("SELECT version FROM access_project_outbox")).length,
        2,
      );
      assert.equal(received.length, 0);
      await db.rawCommand(
        "DELETE FROM access_members WHERE tenant_id=1 AND project_id=10 AND user_id=7",
      );
      const exited = once(writer.child, "exit");
      writer.child.kill("SIGKILL");
      await exited;
      const latest = once(updates, "latest", {
        signal: AbortSignal.timeout(15000),
      });
      const denied = once(updates, "watchError", {
        signal: AbortSignal.timeout(15000),
      });
      const [, , , [codes]] = await Promise.all([
        start().ready,
        start().ready,
        latest,
        denied,
      ]);
      assert.deepEqual(codes, [errorCode.FORBIDDEN]);
      assert.deepEqual(seen, [{ id: 10, name: "Home", version: 1 }]);
      assert.deepEqual(received, [
        { id: 10, name: "Queued", version: 2 },
        { id: 10, name: "Second", version: 3 },
      ]);
      // Redis can acknowledge before the SQL deletion commits.
      const deadline = Date.now() + 5000;
      while (
        (await db.rawQuery("SELECT version FROM access_project_outbox")).length
      ) {
        assert.ok(Date.now() < deadline, "outbox did not drain");
        await delay(20);
      }
      await verifyLostAck(db, database + ":retry");
      await t.test("locked publishes, tenant ordering and graceful stop", () =>
        verifyCompetingOutboxWorkers(db, database + ":locks"),
      );
    } finally {
      closeWatch?.();
      redis.disconnect();
      await Promise.all(servers.map((server) => server.stop()));
      await db.release();
      try {
        if (created) await admin.rawCommand("DROP DATABASE " + database);
      } finally {
        await admin.release();
      }
    }
  });
}
