import { EventEmitter } from "node:events";
import type { DBClient } from "@kataori/db";
import { Repeater } from "graphql-yoga";
import { Redis } from "ioredis";
import { startProjectOutbox } from "./project-outbox.js";

export type ProjectState = { id: number; name: string; version: number };
type Change = { tenantId: number; project: ProjectState };
const closedEvent = Symbol("closed");
const refreshed = Symbol("resubscribed");
const topic = (tenantId: number, id: number) => `${tenantId}:${id}`;

/** Create once per server. All replicas of one deployment must use the same Redis channel. */
export function createProjectEvents(
  redis?: { url: string; channel: string } & (
    | { delivery?: "direct" }
    | { delivery: "outbox"; db: DBClient }
  ),
) {
  const listeners = new EventEmitter().setMaxListeners(0);
  const publisher =
    redis &&
    new Redis(redis.url, {
      lazyConnect: true,
      protocol: 2,
      commandTimeout: 5000,
      maxRetriesPerRequest: 1,
    });
  const subscriber = publisher?.duplicate({
    connectionName: redis?.channel,
    autoResubscribe: false,
  });
  let closed = false;
  function deliver(change: Change) {
    listeners.emit(topic(change.tenantId, change.project.id), change.project);
  }
  subscriber?.on("message", (channel: string, message: string) => {
    if (channel !== redis?.channel) return;
    // This channel is dedicated to project changes in this deployment.
    try {
      const change = JSON.parse(message);
      if (
        Number.isSafeInteger(change?.tenantId) &&
        Number.isSafeInteger(change.project?.id) &&
        Number.isSafeInteger(change.project.version) &&
        typeof change.project.name === "string"
      )
        deliver(change);
    } catch {
      /* Ignore malformed broker messages. */
    }
  });
  // Re-read current state after a Redis outage, even if the browser stayed connected.
  let reconnecting = false;
  if (subscriber && redis) {
    subscriber.on("close", () => {
      reconnecting = true;
    });
    subscriber.on("ready", async () => {
      if (!reconnecting || closed) return;
      try {
        await subscriber.subscribe(redis.channel);
        listeners.emit(refreshed);
      } catch {
        if (!closed && subscriber.status === "ready")
          subscriber.disconnect(true);
      }
    });
  }
  async function publish(tenantId: number, project: ProjectState) {
    if (closed) throw new Error("Project events are closed");
    const change = { tenantId, project };
    if (redis && publisher)
      await publisher.publish(redis.channel, JSON.stringify(change));
    else deliver(change);
  }
  const outbox =
    redis?.delivery === "outbox"
      ? startProjectOutbox(redis.db, redis.channel, publish)
      : undefined;
  return {
    enqueue: outbox?.enqueue,
    publish,
    stream(tenantId: number, id: number, initialSnapshot: boolean) {
      return new Repeater<ProjectState | null, void>(async (push, stop) => {
        if (closed) throw new Error("Project events are closed");
        if (subscriber && redis) await subscriber.subscribe(redis.channel);
        if (closed || (subscriber && subscriber.status !== "ready"))
          throw new Error("Subscription broker unavailable");
        const key = topic(tenantId, id);
        const end = () => stop();
        const changed = (state: ProjectState | null) => {
          try {
            void push(state).catch(stop);
          } catch (error) {
            stop(error);
          }
        };
        const snapshot = () => changed(null);
        listeners.on(key, changed).on(closedEvent, end);
        if (initialSnapshot) listeners.on(refreshed, snapshot);
        try {
          // Queue the snapshot marker only after SUBSCRIBE acknowledgement and listener registration.
          if (initialSnapshot) await push(null);
          await stop;
        } finally {
          listeners
            .off(key, changed)
            .off(closedEvent, end)
            .off(refreshed, snapshot);
        }
      });
    },
    close(): void | Promise<void> {
      closed = true;
      listeners.emit(closedEvent);
      subscriber?.disconnect();
      publisher?.disconnect();
      return outbox?.stop();
    },
  };
}
