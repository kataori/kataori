import { QExpr as qe } from "@kataori/db";
import { GraphQLError, graphql, parse, subscribe } from "graphql";
import { vi } from "vitest";
import {
  createKataori,
  EntityBuilder,
  gql,
  type OperationGuard,
} from "./index.js";

test.each(["query", "mutation"] as const)(
  "%s runs async decoding, checks, guards and resolver in order with typed params",
  async (kind) => {
    const order: string[] = [];
    const app = createKataori({
      entities: {},
      context: () => {
        order.push("context");
        return { userId: 7 };
      },
    });
    if (kind === "mutation")
      app.query("ping", { type: gql.type("Int"), resolve: () => 1 });
    app[kind]("run", {
      type: gql.type("Int"),
      args: { id: gql.type("ID") },
      decode: async (args) => {
        order.push("decode");
        return { id: Number(args.id) };
      },
      check: [
        async ({ params, args, info }) => {
          expect(args.id).toBe("7");
          expect(params.id).toBe(7);
          expect(info.fieldName).toBe("run");
          order.push("check1");
          return true;
        },
        () => {
          order.push("check2");
          return true;
        },
      ],
      guards: [
        async ({ params, ctx }) => {
          order.push("guard1");
          return params.id === ctx.userId;
        },
        () => {
          order.push("guard2");
          return true;
        },
      ],
      resolve: ({ params }) => {
        order.push("resolve");
        return params.id;
      },
    });
    const result = await graphql({
      schema: app.build().schema,
      source: `${kind} { run(id:"7") }`,
    });
    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({ run: 7 });
    expect(order).toEqual([
      "context",
      "decode",
      "check1",
      "check2",
      "guard1",
      "guard2",
      "resolve",
    ]);
  },
);

test.each(["query", "mutation"] as const)(
  "%s rejects each failed stage before any later stage or resolver side effect",
  async (kind) => {
    for (const stage of ["decode", "check", "guard"] as const) {
      const decode = vi.fn(async () => {
        if (stage === "decode")
          throw new GraphQLError("bad id", {
            extensions: { code: "INVALID_ID" },
          });
        return { id: 7 };
      });
      const check = vi.fn(async () => stage !== "check");
      const guard = vi.fn(async () => stage !== "guard");
      const laterCheck = vi.fn(() => true);
      const laterGuard = vi.fn(() => true);
      const resolve = vi.fn(() => 7);
      const app = createKataori({ entities: {} }).query("ping", {
        type: gql.type("Int"),
        resolve: () => 1,
      });
      app[kind]("run", {
        type: gql.type("Int"),
        decode,
        check: [check, laterCheck],
        guards: [guard, laterGuard],
        resolve,
      });
      const result = await graphql({
        schema: app.build().schema,
        source: `${kind} { run }`,
      });
      expect(result.errors?.[0].extensions.code).toBe(
        {
          decode: "INVALID_ID",
          check: "BAD_USER_INPUT",
          guard: "FORBIDDEN",
        }[stage],
      );
      expect(resolve).not.toHaveBeenCalled();
      if (stage !== "guard") expect(guard).not.toHaveBeenCalled();
      if (stage === "decode") expect(check).not.toHaveBeenCalled();
      if (stage !== "guard") expect(laterCheck).not.toHaveBeenCalled();
      expect(laterGuard).not.toHaveBeenCalled();
    }
  },
);

describe.each(["check", "guard"] as const)("%s errors", (hook) => {
  test.each(["query", "mutation", "subscription"] as const)(
    "%s preserves the message and extensions thrown by the hook and stops the operation",
    async (kind) => {
      const error = new GraphQLError("Project is archived", {
        extensions: { code: "PROJECT_ARCHIVED", projectId: "p1" },
      });
      const laterCheck = vi.fn(() => true);
      const laterGuard = vi.fn(() => true);
      const fail = () => {
        if (kind === "query") throw error;
        return Promise.reject(error);
      };
      const handler = vi.fn();
      const operation = {
        type: gql.type("Int"),
        check: hook === "check" ? [fail, laterCheck] : [],
        guards: hook === "guard" ? [fail, laterGuard] : [laterGuard],
      };
      const app = createKataori({ entities: {} }).query("ping", {
        type: gql.type("Int"),
        resolve: () => 1,
      });
      if (kind === "subscription")
        app.subscription("run", { ...operation, subscribe: handler });
      else app[kind]("run", { ...operation, resolve: handler });
      const schema = app.build().schema;
      const source = kind + " { run }";
      const result =
        kind === "subscription"
          ? await subscribe({ schema, document: parse(source) })
          : await graphql({ schema, source });
      expect(result).toMatchObject({
        errors: [
          {
            message: error.message,
            extensions: { code: "PROJECT_ARCHIVED", projectId: "p1" },
            path: ["run"],
          },
        ],
      });
      expect(laterCheck).not.toHaveBeenCalled();
      expect(laterGuard).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();
    },
  );
});

test.each([undefined, null, 1, "yes"])(
  "a non-boolean hook result %p never permits execution",
  async (value) => {
    for (const hook of ["check", "guard"] as const) {
      const resolve = vi.fn(() => 1);
      const app = createKataori({ entities: {} }).query("run", {
        type: gql.type("Int"),
        ...(hook === "check"
          ? { check: async () => value as never }
          : { guards: [async () => value as never] }),
        resolve,
      });
      const result = await graphql({
        schema: app.build().schema,
        source: "{run}",
      });
      expect(result.errors?.[0].extensions.code).toBe(
        hook === "check" ? "BAD_USER_INPUT" : "FORBIDDEN",
      );
      expect(resolve).not.toHaveBeenCalled();
    }
  },
);

test("context, GraphQL coercion and custom input validation happen before decoding", async () => {
  const Input = gql.defineType(
    { name: "Input", type: "input", fields: { text: gql.type("String") } },
    (v): v is { text: string } =>
      typeof v === "object" && v !== null && "text" in v && v.text !== "",
  );
  const decode = vi.fn((args: { input: { text: string } }) => args.input.text);
  const guard = vi.fn(() => true);
  const app = createKataori({
    entities: {},
    types: [Input],
    context: (raw: unknown) => {
      if (raw !== "ok") throw new Error("context required");
      return { ok: true };
    },
  }).query("run", {
    type: gql.type("String"),
    args: { input: gql.type(Input) },
    decode,
    guards: [guard],
    resolve: ({ params }) => params,
  });
  const schema = app.build().schema;
  for (const source of ['{run(input:{text:""})}', "{run(input:{text:1})}"])
    expect(
      (await graphql({ schema, source, contextValue: "ok" })).errors,
    ).toHaveLength(1);
  expect(
    (await graphql({ schema, source: '{run(input:{text:"ok"})}' })).errors?.[0]
      .message,
  ).toBe("context required");
  expect(decode).not.toHaveBeenCalled();
  expect(guard).not.toHaveBeenCalled();
});

test("omitting decode exposes args as params, preserves omission/null and snapshots hook arrays", async () => {
  const seen = vi.fn();
  const guards: OperationGuard<unknown, { value?: string | null }>[] = [
    ({ params }) => params.value !== "blocked",
  ];
  const app = createKataori({ entities: {} }).query("run", {
    type: gql.type("String"),
    args: { value: gql.type("String", false, true) },
    guards,
    resolve: ({ params, args }) => {
      expect(params).toBe(args);
      seen(params);
      return params.value ?? "default";
    },
  });
  guards[0] = () => true;
  const schema = app.build().schema;
  expect(
    (await graphql({ schema, source: "{a:run b:run(value:null)}" })).data,
  ).toEqual({ a: "default", b: "default" });
  expect(seen.mock.calls[0][0]).not.toHaveProperty("value");
  expect(seen.mock.calls[1][0]).toHaveProperty("value", null);
  expect(
    (await graphql({ schema, source: '{run(value:"blocked")}' })).errors?.[0]
      .extensions.code,
  ).toBe("FORBIDDEN");
});

test("async checker exceptions retain their GraphQL error and output validation still runs", async () => {
  const error = new GraphQLError("owner required", {
    extensions: { code: "OWNER_REQUIRED" },
  });
  const app = createKataori({ entities: {} })
    .query("denied", {
      type: gql.type("Int"),
      guards: [
        async () => {
          throw error;
        },
      ],
      resolve: () => 1,
    })
    .query("bad", {
      type: gql.type("Int"),
      decode: () => "decoded",
      guards: [() => true],
      resolve: () => "wrong" as never,
    });
  const schema = app.build().schema;
  expect(
    (await graphql({ schema, source: "{denied}" })).errors?.[0].originalError,
  ).toBe(error);
  expect(
    (await graphql({ schema, source: "{bad}" })).errors?.[0].message,
  ).toContain("Query.bad");
});

test.each(["entityQuery", "entityQueryOne"] as const)(
  "%s shares decoded params and stops before query/DB when guard fails",
  async (kind) => {
    const User = new EntityBuilder("User", "users", "id")
      .addColumn("id", gql.type("Int"), Number)
      .build();
    const rawQuery = vi.fn().mockResolvedValue([[7]]);
    const query = vi.fn(({ params }: { params: { id: number } }) => ({
      where: qe.eq(qe.field("t0", "id"), qe.value(params.id)),
    }));
    const app = createKataori({
      entities: { User },
      client: { rawQuery, rawCommand: vi.fn() },
    });
    const operation = {
      entity: "User" as const,
      args: { id: gql.type("ID") },
      decode: ({ id }: { id: string | number }) => ({ id: Number(id) }),
      check: ({ params }: { params: { id: number } }) =>
        Number.isSafeInteger(params.id),
      guards: [({ params }: { params: { id: number } }) => params.id === 7],
      query,
    };
    if (kind === "entityQuery") app.entityQuery("run", operation);
    else app.entityQueryOne("run", operation);
    const schema = app.build().schema;
    const result = await graphql({ schema, source: '{run(id:"7"){id}}' });
    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({
      run: kind === "entityQuery" ? [{ id: 7 }] : { id: 7 },
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(
      (await graphql({ schema, source: '{run(id:"8"){id}}' })).errors?.[0]
        .extensions.code,
    ).toBe("FORBIDDEN");
    expect(rawQuery).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
  },
);
