import { parse, subscribe } from "graphql";
import { vi } from "vitest";
import { createKataori, EntityBuilder, gql } from "./index.js";

const User = new EntityBuilder("User", "users", "id")
  .addColumn("id", gql.type("Int"), Number)
  .build();
function setup() {
  const context = vi.fn((raw: unknown) => {
    if (typeof raw !== "string") throw Error("expected tenant name");
    return { tenant: raw };
  });
  const client = {
    rawQuery: vi.fn().mockResolvedValue([[1]]),
    rawCommand: vi.fn(),
  };
  const app = createKataori({ entities: { User }, context, client }).query(
    "ready",
    { type: gql.type("Boolean"), resolve: () => true },
  );
  return { app, context, client };
}

test("subscriptions decode arguments, authorize before opening and restore the subscriber context for iteration and cleanup", async () => {
  const { app, client, context } = setup();
  const closed: string[] = [];
  app.subscription("updates", {
    args: { label: gql.type("String") },
    type: gql.type("String"),
    decode: ({ label }) => ({ label: label.toUpperCase() }),
    check: ({ params }) => params.label.length > 0,
    guards: [({ ctx }) => ctx.tenant !== "blocked"],
    async *subscribe({ runner, params }) {
      try {
        yield app.getContext().tenant +
          params.label +
          (await runner("User").count());
        yield app.getContext().tenant;
      } finally {
        closed.push(app.getContext().tenant);
      }
    },
  });
  const { schema, typeDefs } = app.build();
  expect(typeDefs).toContain("updates(label: String!): String!");
  const start = (tenant: string) =>
    subscribe({
      schema,
      contextValue: tenant,
      document: parse('subscription { message: updates(label:"x") }'),
    });
  const a = await start("a"),
    b = await start("b");
  if (!(Symbol.asyncIterator in a) || !(Symbol.asyncIterator in b))
    throw Error("expected streams");
  const itA = a[Symbol.asyncIterator](),
    itB = b[Symbol.asyncIterator]();
  const first = await Promise.all([itA.next(), itB.next()]);
  expect(first.map((event) => event.value?.data)).toEqual([
    { message: "aX1" },
    { message: "bX1" },
  ]);
  expect((await itA.next()).value?.data).toEqual({ message: "a" });
  await itA.return!();
  await itB.return!();
  expect(closed).toEqual(["a", "b"]);
  expect(context).toHaveBeenCalledTimes(2);
  expect(client.rawQuery).toHaveBeenCalledTimes(2);
});

test("rejected checks and guards never open a subscription source", async () => {
  const { app } = setup();
  const open = vi.fn(async function* () {
    yield 1;
  });
  app.subscription("count", {
    args: { value: gql.type("Int") },
    type: gql.type("Int"),
    check: ({ args }) => args.value > 0,
    guards: [({ ctx }) => ctx.tenant === "allowed"],
    subscribe: open,
  });
  const { schema } = app.build();
  for (const [value, code] of [
    [0, "BAD_USER_INPUT"],
    [1, "FORBIDDEN"],
  ] as const) {
    await expect(
      subscribe({
        schema,
        contextValue: "blocked",
        document: parse("subscription { count(value:" + value + ") }"),
      }),
    ).resolves.toMatchObject({ errors: [{ extensions: { code } }] });
  }
  expect(open).not.toHaveBeenCalled();
});

test("invalid event values are reported on that event and later events still execute", async () => {
  const { app } = setup();
  const initial = app.build();
  app.subscription("count", {
    type: gql.type("Int"),
    async *subscribe() {
      yield "3" as never;
      yield 4;
    },
  });
  expect(initial.schema.getSubscriptionType()).toBeUndefined();
  expect(() =>
    app.subscription("count", {
      type: gql.type("Int"),
      subscribe: async function* () {
        yield 2;
      },
    }),
  ).toThrow("Duplicate Subscription");
  const stream = await subscribe({
    schema: app.build().schema,
    contextValue: "ok",
    document: parse("subscription {count}"),
  });
  if (!(Symbol.asyncIterator in stream)) throw Error("expected stream");
  const events = stream[Symbol.asyncIterator]();
  expect((await events.next()).value?.errors?.[0].message).toContain(
    "Subscription.count",
  );
  expect((await events.next()).value?.data).toEqual({ count: 4 });
  expect((await events.next()).done).toBe(true);
});

test("a source error propagates and iterator cleanup runs in the subscriber context", async () => {
  const { app } = setup();
  const failure = Error("broker closed");
  const closed = vi.fn();
  app.subscription("value", {
    type: gql.type("Int"),
    async *subscribe() {
      try {
        yield 1;
        throw failure;
      } finally {
        closed(app.getContext().tenant);
      }
    },
  });
  const stream = await subscribe({
    schema: app.build().schema,
    contextValue: "a",
    document: parse("subscription {value}"),
  });
  if (!(Symbol.asyncIterator in stream)) throw Error("expected stream");
  const iterator = stream[Symbol.asyncIterator]();
  await iterator.next();
  await expect(iterator.next()).rejects.toBe(failure);
  expect(closed).toHaveBeenCalledWith("a");
});
