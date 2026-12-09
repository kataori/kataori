import { createHash } from "node:crypto";
import type { DBClient, TransactionExecutor } from "@kataori/db";
import type { ProjectState } from "./project-events.js";

/** One worker per server. A crash after publish and before commit can redeliver. */
export function startProjectOutbox(
  db: DBClient,
  channel: string,
  publish: (tenantId: number, state: ProjectState) => Promise<void>,
) {
  // Redis channels are byte-sensitive even on a case-insensitive database.
  const channelKey = createHash("sha256").update(channel).digest("hex");
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let active: Promise<void>;
  let intervalMs = 500;
  async function drain() {
    while (!stopped) {
      // Discover work without a locking range scan: a slow Redis request
      // should only hold the lock on the exact outbox row being published.
      const heads = await db.query`
        SELECT e.tenant_id, e.project_id, e.version FROM access_project_outbox e
        WHERE e.channel_key = ${channelKey} AND NOT EXISTS (
          SELECT 1 FROM access_project_outbox prior
          WHERE prior.channel_key=e.channel_key AND prior.tenant_id=e.tenant_id
            AND prior.project_id=e.project_id AND prior.version<e.version
        ) ORDER BY e.queued_at, e.tenant_id, e.project_id, e.version LIMIT 32`;
      let published = false;
      for (const { tenant_id, project_id, version } of heads) {
        if (stopped) return;
        const sent = await db.withTransaction(async (tx) => {
          const [row] = await tx.query`
            SELECT name FROM access_project_outbox
            WHERE channel_key=${channelKey} AND tenant_id=${tenant_id} AND project_id=${project_id} AND version=${version}
            FOR UPDATE SKIP LOCKED`;
          if (!row) return false;
          await publish(Number(tenant_id), {
            id: Number(project_id),
            name: String(row.name),
            version: Number(version),
          });
          await tx.command`DELETE FROM access_project_outbox
            WHERE channel_key=${channelKey} AND tenant_id=${tenant_id} AND project_id=${project_id} AND version=${version}`;
          return true;
        });
        published ||= sent;
      }
      if (!published) return;
    }
  }
  function poll() {
    active = drain()
      .then(
        () => {
          intervalMs = 500;
        },
        (error: unknown) => {
          intervalMs = Math.min(intervalMs * 2, 30000);
          if (!stopped)
            console.error("Project outbox delivery will retry", error);
        },
      )
      .finally(() => {
        if (!stopped) timer = setTimeout(poll, intervalMs).unref();
      });
  }
  poll();
  return {
    async enqueue(
      tx: TransactionExecutor,
      tenantId: number,
      project: ProjectState,
    ) {
      await tx.command`INSERT INTO access_project_outbox
        (channel_key,tenant_id,project_id,version,name)
        VALUES (${channelKey},${tenantId},${project.id},${project.version},${project.name})`;
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await active;
    },
  };
}
