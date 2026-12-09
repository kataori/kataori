import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import type { DBClient } from "@kataori/db";
import { startProjectOutbox } from "../../../examples/playground/project-outbox.js";

/** Hold one publish open so a second worker has to encounter the active row lock. */
export async function verifyCompetingOutboxWorkers(
  db: DBClient,
  channel: string,
) {
  const signals = new EventEmitter();
  const milestone = (name: string) =>
    once(signals, name, { signal: AbortSignal.timeout(8000) });
  const release = Promise.withResolvers<void>();
  const sent: string[] = [];
  const first = startProjectOutbox(db, channel, async (tenant, project) => {
    sent.push("first/" + tenant + "/" + project.name);
    signals.emit("locked");
    await release.promise;
  });
  let second: ReturnType<typeof startProjectOutbox> | undefined;
  try {
    // An enqueue that succeeds inside a transaction that subsequently rolls back
    // must leave neither a notification nor a row for the workers to claim.
    const project = { id: 10, version: 2, name: "original" };
    await assert.rejects(
      db.withTransaction(async (tx) => {
        await first.enqueue(tx, 1, { ...project, name: "rolled back" });
        throw new Error("abort after enqueue");
      }),
      /abort after enqueue/,
    );
    const locked = milestone("locked");
    await db.withTransaction(async (tx) => {
      await first.enqueue(tx, 1, project);
      await first.enqueue(tx, 1, { ...project, version: 3, name: "newer" });
      await first.enqueue(tx, 2, { ...project, name: "other tenant" });
    });
    await locked;
    let stopped = false;
    const stopping = first.stop().then(() => {
      stopped = true;
    });
    const other = milestone("other");
    second = startProjectOutbox(db, channel, async (tenant, state) => {
      sent.push("second/" + tenant + "/" + state.name);
      signals.emit(tenant === 2 ? "other" : "next");
    });
    await other;
    assert.equal(stopped, false);
    assert.deepEqual(sent, ["first/1/original", "second/2/other tenant"]);
    const next = milestone("next");
    release.resolve();
    await stopping;
    await next;
  } finally {
    release.resolve();
    await Promise.all([first.stop(), second?.stop()]);
  }
  assert.deepEqual(sent, [
    "first/1/original",
    "second/2/other tenant",
    "second/1/newer",
  ]);
  assert.equal(
    (await db.rawQuery("SELECT version FROM access_project_outbox")).length,
    0,
  );
}
