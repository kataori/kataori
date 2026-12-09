import { QExpr as qe } from "@kataori/db";
import {
  createKataori,
  EntityBuilder,
  gql,
  type OperationGuard,
} from "../../packages/entity/src/index.js";

type Context = { userId: number; role: string };
const User = new EntityBuilder("User", "users", "id")
  .addColumn("id", gql.type("Int"), Number)
  .build();
const app = createKataori({
  entities: { User },
  context: (_raw: unknown): Context => ({ userId: 1, role: "admin" }),
});
const owner: OperationGuard<Context, { id: number }> = ({ params, ctx }) =>
  params.id === ctx.userId;

app.query("decoded", {
  type: gql.type("Int"),
  args: { id: gql.type("ID"), term: gql.type("String", false, true) },
  decode: (args) => ({ id: Number(args.id), term: args.term?.trim() ?? "" }),
  check: [
    ({ args, params, ctx, runner }) => {
      const raw: string | number = args.id;
      const id: number = params.id;
      const term: string = params.term;
      const role: string = ctx.role;
      runner("User").select(["id"]);
      // @ts-expect-error decoded numeric id is not a string
      const wrong: string = params.id;
      // @ts-expect-error unregistered params are absent
      params.missing;
      void [raw, id, term, role, wrong];
      return params.id > 0;
    },
  ],
  guards: [
    owner,
    async ({ ctx, params }) => ctx.role === "admin" && params.term.length >= 0,
  ],
  resolve: ({ params }) => params.id,
});
app.mutation("date", {
  type: gql.type("String"),
  args: { value: gql.type("String") },
  decode: async ({ value }) => ({ date: new Date(value) }),
  check: ({ params }) => Number.isFinite(params.date.getTime()),
  guards: [({ ctx }) => ctx.role === "admin"],
  resolve: ({ params, args }) => {
    const value: string = args.value;
    const date: Date = params.date;
    void value;
    return date.toISOString();
  },
});
app.query("unchanged", {
  type: gql.type("Int"),
  args: { limit: gql.type("Int", false, true) },
  guards: [
    ({ params }) => {
      const n: number | null | undefined = params.limit;
      return n !== 0;
    },
  ],
  resolve: ({ params }) => params.limit ?? 1,
});
app.entityQuery("users", {
  entity: "User",
  args: { limit: gql.type("String") },
  decode: ({ limit }) => ({ limit: Number(limit) }),
  check: ({ params }) => params.limit > 0,
  guards: [({ ctx }) => ctx.role === "admin"],
  query: ({ params }) => ({ limit: params.limit }),
});
app.entityQueryOne("user", {
  entity: "User",
  args: { id: gql.type("ID") },
  decode: ({ id }) => ({ id: Number(id) }),
  guards: [owner],
  query: ({ params }) => ({
    where: ({ field }) => qe.eq(field("id"), qe.value(params.id)),
  }),
});
app.query("badCheck", {
  type: gql.type("Int"),
  // @ts-expect-error check cannot return a message instead of a boolean
  check: () => "invalid",
  resolve: () => 1,
});
app.query("badOutput", {
  type: gql.type("Int"),
  decode: () => ({ text: "value" }),
  // @ts-expect-error decoded params do not weaken output validation
  resolve: ({ params }) => params.text,
});
// @ts-expect-error numeric params checker requires decoding the GraphQL ID
app.query("missingDecoder", {
  type: gql.type("Int"),
  args: { id: gql.type("ID") },
  guards: [owner],
  resolve: () => 1,
});
app.query("wrongDecoder", {
  type: gql.type("Int"),
  args: { id: gql.type("ID") },
  // @ts-expect-error checker expects numeric id, not decoded string
  decode: ({ id }) => ({ id: String(id) }),
  guards: [owner],
  resolve: () => 1,
});

app.query("invalidGuard", {
  type: gql.type("Int"),
  // @ts-expect-error guards must return an explicit boolean
  guards: [() => undefined],
  resolve: () => 1,
});
const login: OperationGuard<Context> = ({ ctx }) => ctx.userId > 0;
const common = [login, owner] as const;
app.mutation("sharedGuards", {
  type: gql.type("String"),
  args: { id: gql.type("ID"), text: gql.type("String") },
  decode: async ({ id, text }) => ({ id: Number(id), text }),
  guards: [
    ...common,
    ({ ctx, params }) => {
      const text: string = params.text;
      const id: number = params.id;
      // @ts-expect-error ctx retains its parsed type
      ctx.missing;
      void [text, id];
      return true;
    },
  ],
  resolve: ({ params }) => params.text,
});
app.query("wrongGuardContext", {
  type: gql.type("Int"),
  // @ts-expect-error a guard cannot require context absent from the app
  guards: [({ ctx }: { ctx: { token: string } }) => !!ctx.token],
  resolve: () => 1,
});
