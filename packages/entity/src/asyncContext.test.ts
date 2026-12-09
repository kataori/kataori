import { AsyncLocalStorage } from "node:async_hooks";
import type { TransactionExecutor, TransactionOptions } from "@kataori/db";
import {
  DBClient,
  type QueryResponse,
  QExpr as qe,
  SQLTransaction,
} from "@kataori/db";
import { graphql } from "graphql";
import { vi } from "vitest";
import { createKataori, EntityBuilder, gql } from "./index.js";

class Transaction extends SQLTransaction {
  commit = vi.fn(async () => {});
  rollback = vi.fn(async () => {});
  discard = vi.fn(async () => {});
  execSql = vi.fn(
    async (_sql: string): Promise<QueryResponse> => [[1]] as never,
  );
}
class Client extends DBClient {
  // biome-ignore lint/complexity/noUselessConstructor: Expose protected constructor for tests.
  constructor() {
    super();
  }
  override get supportsTransactionConnectionPolicy() {
    return true;
  }
  override get supportsTransactionCancellation() {
    return true;
  }
  transactions: Transaction[] = [];
  transaction = vi.fn(async (_options?: TransactionOptions) => {
    const tx = new Transaction();
    this.transactions.push(tx);
    return tx;
  });
  release = vi.fn(async () => {});
  execSql = vi.fn(
    async (_sql: string): Promise<QueryResponse> => [[2]] as never,
  );
}
function setup() {
  const context = vi.fn((raw: unknown) => {
    if (
      !raw ||
      typeof raw !== "object" ||
      !("tenant" in raw) ||
      typeof raw.tenant !== "number"
    )
      throw new Error("invalid tenant");
    return { tenant: raw.tenant };
  });
  const User = new EntityBuilder("User", "users", "id")
    .scope("tenant", ({ ctx, field }) =>
      qe.eq(field("tenant"), qe.value((ctx as { tenant: number }).tenant)),
    )
    .addColumn("id", gql.type("Int"), Number)
    .build();
  const client = new Client();
  const app = createKataori({ entities: { User }, client, context });
  return { app, client, context };
}

test("run isolates parallel requests and apps, restores parent context and parses once", async () => {
  const { app, context, client } = setup();
  const other = setup().app;
  await Promise.all(
    [1, 2].map((tenant) =>
      app.run({ tenant }, async () => {
        await Promise.resolve();
        expect(app.getContext()).toEqual({ tenant });
        expect(() => other.getContext()).toThrow("No execution context");
        await app.runner("User").count({});
        await app.run({ tenant: tenant + 10 }, async () => {
          await other.run({ tenant: 99 }, async () => {
            expect(app.getContext().tenant).toBe(tenant + 10);
            expect(other.getContext().tenant).toBe(99);
          });
        });
        expect(app.getContext().tenant).toBe(tenant);
      }),
    ),
  );
  expect(context).toHaveBeenCalledTimes(4);
  expect(client.execSql.mock.calls.map(([sql]) => sql)).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/`tenant`\s+= 1/),
      expect.stringMatching(/`tenant`\s+= 2/),
    ]),
  );
  expect(() => app.getContext()).toThrow("No execution context");
});

test("missing/invalid context fails before client access; explicit ctx overrides only one query", async () => {
  const { app, client } = setup();
  await expect(app.runner("User").count({})).rejects.toThrow(
    "No execution context",
  );
  await expect(app.db.query`SELECT 1`).rejects.toThrow("No execution context");
  await expect(app.getClient()).rejects.toThrow("No execution context");
  await expect(app.transaction(async () => 1)).rejects.toThrow(
    "No execution context",
  );
  await expect(
    app.run({ tenant: "bad" } as never, async () => 1),
  ).rejects.toThrow("invalid tenant");
  expect(client.execSql).not.toHaveBeenCalled();
  expect(client.transaction).not.toHaveBeenCalled();
  await app.run({ tenant: 1 }, async () => {
    await expect(app.run(undefined as never, () => 1)).rejects.toThrow(
      "invalid tenant",
    );
    await app.runner("User").count({ ctx: { tenant: 2 } });
    expect(app.getContext().tenant).toBe(1);
    await app.runner("User").exists({});
  });
  await app.runner("User").count({ ctx: { tenant: 3 } });
  expect(client.execSql.mock.calls.map(([sql]) => sql)).toEqual([
    expect.stringMatching(/`tenant`\s+= 2/),
    expect.stringMatching(/`tenant`\s+= 1/),
    expect.stringMatching(/`tenant`\s+= 3/),
  ]);
});

test("transaction shares SQL and runner operations, returns values and restores the default client", async () => {
  const { app, client } = setup();
  let retained!: TransactionExecutor;
  const value = await app.run({ tenant: 7 }, async () => {
    const result = await app.transaction(async (tx) => {
      retained = tx;
      expect(await app.getClient()).toBe(tx);
      await app.db
        .command`UPDATE users SET name = ${"Alice"} WHERE tenant = ${app.getContext().tenant}`;
      await app.db.query`SELECT ${1}`;
      expect(await app.runner("User").count({})).toBe(1);
      expect(await app.runner("User").exists({})).toBe(true);
      expect(await app.runner("User").fetchOne({ target: ["id"] })).toEqual({
        id: 1,
      });
      return "done";
    });
    expect(await app.getClient()).toBe(client);
    expect(await app.runner("User").count({})).toBe(2);
    return result;
  });
  expect(value).toBe("done");
  expect(client.transactions[0].execSql).toHaveBeenCalledTimes(5);
  expect(client.transactions[0].commit).toHaveBeenCalledTimes(1);
  expect(client.transactions[0].rollback).not.toHaveBeenCalled();
  await expect(retained.rawQuery("late")).rejects.toThrow("already finished");
  expect(client.release).not.toHaveBeenCalled();
});

test("callback and swallowed SQL failures rollback; commit failures propagate", async () => {
  const { app, client } = setup();
  const error = new Error("failed");
  await app.run({ tenant: 1 }, async () => {
    await expect(
      app.transaction(async () => {
        await app.db.command`UPDATE users SET name = ${"bad"}`;
        throw error;
      }),
    ).rejects.toBe(error);
    await expect(
      app.transaction(async () => {
        client.transactions[1].execSql.mockRejectedValue(error);
        await app
          .runner("User")
          .count({})
          .catch(() => 0);
      }),
    ).rejects.toBe(error);
    await expect(
      app.transaction(async () => {
        client.transactions[2].commit.mockRejectedValue(error);
      }),
    ).rejects.toThrow("commit failed");
  });
  expect(client.transactions[0].rollback).toHaveBeenCalledTimes(1);
  expect(client.transactions[1].rollback).toHaveBeenCalledTimes(1);
  expect(client.transactions[2].discard).toHaveBeenCalledTimes(1);
});

test("nested transactions are rejected even with a child run or explicit client; siblings remain independent", async () => {
  const { app, client } = setup();
  const override = new Client();
  await app.run({ tenant: 1 }, async () => {
    await app.transaction(async () => {
      await expect(app.transaction(async () => {})).rejects.toThrow(
        "Nested transactions",
      );
      await expect(
        app.run({ tenant: 2 }, () =>
          app.transaction(async () => {}, { client: override }),
        ),
      ).rejects.toThrow("Nested transactions");
      expect(override.transaction).not.toHaveBeenCalled();
    });
    await Promise.all(
      [1, 2].map(() =>
        app.transaction(async (tx) => {
          await Promise.resolve();
          expect(await app.getClient()).toBe(tx);
          await app.runner("User").count({});
        }),
      ),
    );
  });
  expect(client.transaction).toHaveBeenCalledTimes(3);
  expect(
    client.transactions.every((tx) => tx.commit.mock.calls.length === 1),
  ).toBe(true);
});

test("explicit client overrides outrank ambient transaction without mutating it", async () => {
  const { app, client } = setup();
  const override = new Client();
  const factory = vi.fn(async () => override);
  const runner = app.runner.withClient(factory);
  await app.run({ tenant: 1 }, async () => {
    await app.transaction(async (tx) => {
      expect(await app.getClient(factory)).toBe(override);
      expect(await runner("User").count({})).toBe(2);
      expect(await app.runner("User").count({})).toBe(1);
      expect(await app.getClient()).toBe(tx);
    });
    await app.transaction(
      async () => {
        await app.runner("User").count({});
      },
      { client: factory, connection: "discard" },
    );
  });
  expect(client.transaction).toHaveBeenCalledTimes(1);
  expect(override.transaction).toHaveBeenCalledWith({ connection: "discard" });
  expect(override.execSql).toHaveBeenCalledTimes(1);
  expect(override.transactions[0].execSql).toHaveBeenCalledTimes(1);
  expect(factory).toHaveBeenCalledTimes(3);
});

test("an executor without transaction support fails without running the callback", async () => {
  const { app } = setup();
  const callback = vi.fn();
  await app.run({ tenant: 1 }, async () => {
    await expect(
      app.transaction(callback, {
        client: { rawQuery: vi.fn(), rawCommand: vi.fn() },
      }),
    ).rejects.toThrow("does not support withTransaction");
  });
  expect(callback).not.toHaveBeenCalled();
});

test("request and transaction contexts cannot be reused after completion, even with an override", async () => {
  const { app, client } = setup();
  let lateRequest!: ReturnType<typeof AsyncLocalStorage.snapshot>;
  await app.run({ tenant: 1 }, async () => {
    lateRequest = AsyncLocalStorage.snapshot();
  });
  expect(() => lateRequest(() => app.getContext())).toThrow("already finished");
  await expect(
    lateRequest(() =>
      app.runner
        .withClient(client)("User")
        .count({ ctx: { tenant: 2 } }),
    ),
  ).rejects.toThrow("already finished");
  await app.run({ tenant: 1 }, async () => {
    let lateTx!: ReturnType<typeof AsyncLocalStorage.snapshot>;
    await app.transaction(async () => {
      lateTx = AsyncLocalStorage.snapshot();
    });
    await expect(lateTx(() => app.getClient(client))).rejects.toThrow(
      "already finished",
    );
    await expect(
      lateTx(() => app.run({ tenant: 2 }, async () => 1)),
    ).rejects.toThrow("already finished");
    expect(await app.getClient()).toBe(client);
  });
  expect(client.execSql).not.toHaveBeenCalled();
});

test("unawaited runner work rolls back and cannot escape through an async client factory", async () => {
  const { app, client } = setup();
  let release!: () => void;
  const blocked = new Promise<void>((r) => {
    release = r;
  });
  const override = new Client();
  const runner = app.runner.withClient(async () => {
    await blocked;
    return override;
  });
  let pending!: Promise<unknown>;
  const outcome = app.run({ tenant: 1 }, () =>
    app.transaction(async () => {
      pending = runner("User")
        .count({})
        .catch((error) => error);
      queueMicrotask(release);
    }),
  );
  await expect(outcome).rejects.toThrow("pending operations");
  expect(await pending).toBeInstanceOf(Error);
  expect(client.transactions[0].rollback).toHaveBeenCalledTimes(1);
  expect(override.execSql).not.toHaveBeenCalled();
});

test("GraphQL automatically propagates context to guards, services and entity queries", async () => {
  const { app, context } = setup();
  app
    .query("tenant", {
      type: gql.type("Int"),
      guards: [({ ctx }) => app.getContext() === ctx],
      resolve: async ({ runner }) => {
        await runner("User").count({});
        return app.getContext().tenant;
      },
    })
    .entityQueryOne("user", { entity: "User" });
  const schema = app.build().schema;
  const results = await Promise.all(
    [1, 2].map((tenant) =>
      graphql({
        schema,
        source: "{tenant user{id}}",
        contextValue: { tenant },
      }),
    ),
  );
  expect(results.map((r) => r.errors)).toEqual([undefined, undefined]);
  expect(results.map((r) => r.data?.tenant)).toEqual([1, 2]);
  expect(context).toHaveBeenCalledTimes(4);
  expect(() => app.getContext()).toThrow("No execution context");
  const inside = await app.run({ tenant: 3 }, () =>
    graphql({ schema, source: "{tenant}" }),
  );
  expect(inside.data?.tenant).toBe(3);
  expect(context).toHaveBeenCalledTimes(5);
});

test("a retained entity runner resolves each request and transaction at execution time", async () => {
  const { app, client, context } = setup();
  const users = app.runner("User");
  const explicit = users.withClient(client);
  expect(context).not.toHaveBeenCalled();
  expect(client.execSql).not.toHaveBeenCalled();
  await Promise.all(
    [7, 8].map((tenant) =>
      app.run({ tenant }, async () => {
        expect(await users.count()).toBe(2);
        await app.transaction(async () => {
          expect(await users.count()).toBe(1);
          expect(await explicit.count()).toBe(2);
          expect(await users.fetchOne({ target: ["id"] })).toEqual({ id: 1 });
        });
        expect(await users.count()).toBe(2);
      }),
    ),
  );
  expect(client.transactions).toHaveLength(2);
  for (const tx of client.transactions) {
    expect(tx.commit).toHaveBeenCalledTimes(1);
    expect(tx.execSql).toHaveBeenCalledTimes(2);
    const statements = tx.execSql.mock.calls.map(([sql]) => sql);
    const tenant = statements[0].includes("= 7") ? 7 : 8;
    for (const statement of statements)
      expect(statement).toMatch(new RegExp("`tenant`\\s+= " + tenant));
  }
  await expect(users.count()).rejects.toThrow("No execution context");
});

test("an entity runner created in a finished scope does not retain that scope", async () => {
  const { app } = setup();
  const users = await app.run({ tenant: 1 }, () =>
    app.transaction(async () => app.runner("User")),
  );
  await app.run({ tenant: 2 }, async () => {
    expect(await users.count()).toBe(2);
    await app.transaction(async () => expect(await users.count()).toBe(1));
  });
});

test("findById uses execution-time context and transaction, including explicit client overrides", async () => {
  const { app, client } = setup();
  const users = app.runner("User");
  await app.run({ tenant: 7 }, async () => {
    expect(await users.findById(2, { target: ["id"] })).toEqual({ id: 2 });
    await app.transaction(async () => {
      expect(await users.findByIdOrThrow(1, { target: ["id"] })).toEqual({
        id: 1,
      });
      expect(
        await users.withClient(client).findById(2, { target: ["id"] }),
      ).toEqual({ id: 2 });
    });
  });
  await expect(users.findById(1, { target: ["id"] })).rejects.toThrow(
    "No execution context",
  );
  expect(client.transactions[0].commit).toHaveBeenCalledTimes(1);
  expect(client.transactions[0].execSql.mock.calls[0][0]).toMatch(
    /`tenant`\s+= 7/,
  );
});

test("app.transaction forwards deadlines and cancellation to the database client", async () => {
  const { app, client } = setup();
  const aborted = new AbortController();
  await app.run({ tenant: 1 }, async () => {
    await expect(
      app.transaction(
        async () => {
          aborted.abort("request closed");
        },
        { signal: aborted.signal },
      ),
    ).rejects.toMatchObject({
      kind: "cancelled",
      outcome: "rolledBack",
      cause: "request closed",
    });
    await expect(
      app.transaction(async () => {}, { acquireTimeoutMs: -1 }),
    ).rejects.toThrow("timeout");
    await expect(
      app.transaction(async () => new Promise<void>(() => {}), {
        timeoutMs: 20,
      }),
    ).rejects.toMatchObject({ kind: "timeout", outcome: "rolledBack" });
  });
  expect(client.transactions).toHaveLength(2);
});
