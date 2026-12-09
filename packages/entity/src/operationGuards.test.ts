import { GraphQLError, graphql } from "graphql";
import { vi } from "vitest";
import {
  createKataori,
  EntityBuilder,
  gql,
  type OperationGuard,
} from "./index.js";

test.each(["query", "mutation"] as const)(
  "%s runs reusable guards with parsed context and decoded params in order",
  async (kind) => {
    const order: string[] = [];
    type Context = { userId: number };
    const loggedIn: OperationGuard<Context> = ({ ctx }) => {
      order.push("login");
      return ctx.userId > 0;
    };
    const owner: OperationGuard<Context, { id: number }> = async (env) => {
      await Promise.resolve();
      expect(env).toEqual({ ctx: { userId: 7 }, params: { id: 7 } });
      order.push("owner");
      return env.ctx.userId === env.params.id;
    };
    const app = createKataori({
      entities: {},
      context: () => ({ userId: 7 }),
    }).query("ping", { type: gql.type("Int"), resolve: () => 1 });
    app[kind]("run", {
      type: gql.type("Int"),
      args: { id: gql.type("ID") },
      decode: async ({ id }) => {
        order.push("decode");
        return { id: Number(id) };
      },
      check: () => {
        order.push("check");
        return true;
      },
      guards: [loggedIn, owner],
      resolve: ({ params }) => {
        order.push("resolve");
        return params.id;
      },
    });
    const result = await graphql({
      schema: app.build().schema,
      source: `${kind}{run(id:"7")}`,
    });
    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({ run: 7 });
    expect(order).toEqual(["decode", "check", "login", "owner", "resolve"]);
  },
);

test.each([false, undefined, null, 1, "yes"])(
  "guard result %p stops later guards and mutation effects",
  async (value) => {
    const later = vi.fn(() => true);
    const resolve = vi.fn(() => 1);
    const app = createKataori({ entities: {} })
      .query("ping", { type: gql.type("Int"), resolve: () => 1 })
      .mutation("run", {
        type: gql.type("Int"),
        guards: [async () => value as never, later],
        resolve,
      });
    const result = await graphql({
      schema: app.build().schema,
      source: "mutation{run}",
    });
    expect(result.errors?.[0].extensions.code).toBe("FORBIDDEN");
    expect(later).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  },
);

test("guard exceptions are preserved and stop execution", async () => {
  const error = new GraphQLError("Login required", {
    extensions: { code: "UNAUTHENTICATED" },
  });
  const later = vi.fn(() => true);
  const resolve = vi.fn(() => 1);
  const app = createKataori({ entities: {} }).query("run", {
    type: gql.type("Int"),
    guards: [
      async () => {
        throw error;
      },
      later,
    ],
    resolve,
  });
  const result = await graphql({ schema: app.build().schema, source: "{run}" });
  expect(result.errors?.[0].originalError).toBe(error);
  expect(later).not.toHaveBeenCalled();
  expect(resolve).not.toHaveBeenCalled();
});

test("guards snapshot shared arrays and keep params isolated across concurrent requests", async () => {
  const guards: OperationGuard<{ userId: number }, { id: number }>[] = [
    async ({ ctx, params }) => {
      await Promise.resolve();
      return ctx.userId === params.id;
    },
  ];
  const app = createKataori({
    entities: {},
    context: (raw) => raw as { userId: number },
  }).query("run", {
    type: gql.type("Int"),
    args: { id: gql.type("Int") },
    guards,
    resolve: ({ params }) => params.id,
  });
  guards[0] = () => true;
  const schema = app.build().schema;
  const results = await Promise.all(
    [1, 2, 1].map((userId) =>
      graphql({ schema, source: "{run(id:1)}", contextValue: { userId } }),
    ),
  );
  expect(results[0].data).toEqual({ run: 1 });
  expect(results[1].errors?.[0].extensions.code).toBe("FORBIDDEN");
  expect(results[2].data).toEqual({ run: 1 });
});

test.each(["check", "guards"] as const)(
  "%s denial cannot be bypassed by other hooks",
  async (stage) => {
    const guard = vi.fn(() => stage !== "guards");
    const resolve = vi.fn(() => 1);
    const app = createKataori({ entities: {} }).query("run", {
      type: gql.type("Int"),
      check: () => stage !== "check",
      guards: [guard],
      resolve,
    });
    const result = await graphql({
      schema: app.build().schema,
      source: "{run}",
    });
    expect(result.errors?.[0].extensions.code).toBe(
      stage === "check" ? "BAD_USER_INPUT" : "FORBIDDEN",
    );
    expect(resolve).not.toHaveBeenCalled();
    if (stage !== "guards") expect(guard).not.toHaveBeenCalled();
  },
);

test.each(["entityQuery", "entityQueryOne"] as const)(
  "%s applies every guard before querying the database",
  async (kind) => {
    const User = new EntityBuilder("User", "users", "id")
      .addColumn("id", gql.type("Int"), Number)
      .build();
    const rawQuery = vi.fn().mockResolvedValue([[7]]);
    const query = vi.fn(() => ({}));
    const app = createKataori({
      entities: { User },
      client: { rawQuery, rawCommand: vi.fn() },
      context: () => ({ userId: 7 }),
    });
    const owner: OperationGuard<{ userId: number }, { id: number }> = ({
      ctx,
      params,
    }) => ctx.userId === params.id;
    const operation = {
      entity: "User" as const,
      args: { id: gql.type("ID") },
      decode: ({ id }: { id: string | number }) => ({ id: Number(id) }),
      guards: [() => true, owner] as const,
      query,
    };
    if (kind === "entityQuery") app.entityQuery("run", operation);
    else app.entityQueryOne("run", operation);
    const schema = app.build().schema;
    const denied = await graphql({ schema, source: '{run(id:"8"){id}}' });
    expect(denied.errors?.[0].extensions.code).toBe("FORBIDDEN");
    expect(query).not.toHaveBeenCalled();
    expect(rawQuery).not.toHaveBeenCalled();
    const allowed = await graphql({ schema, source: '{run(id:"7"){id}}' });
    expect(allowed.errors).toBeUndefined();
    expect(allowed.data).toEqual({
      run: kind === "entityQuery" ? [{ id: 7 }] : { id: 7 },
    });
    expect(rawQuery).toHaveBeenCalledTimes(1);
  },
);
