import {
  createKataori,
  EntityBuilder,
  gql,
} from "../../packages/entity/src/index.js";

const User = new EntityBuilder("User", "users", "id")
  .addComputedField("age", gql.type("Int"), [], () => 42)
  .build();
const Timestamp = gql.defineType(
  { name: "Timestamp", type: "scalar" },
  (v): v is Date => v instanceof Date,
);
const app = createKataori({
  entities: { User },
  types: [Timestamp],
  context: (_raw: unknown) => ({ tenant: "a" }),
});
app.entityQuery("users", {
  entity: "User",
  args: { limit: gql.type("Int", false, true) },
  query: ({ args, ctx }) => {
    const limit: number | null | undefined = args.limit;
    const tenant: string = ctx.tenant;
    void tenant;
    return { limit: limit ?? 10 };
  },
});
// @ts-expect-error entity must be registered
app.entityQuery("wrong", { entity: "Missing" });
app.query("age", {
  type: gql.type("Int"),
  args: { id: gql.type("ID") },
  resolve: async ({ args, ctx, runner }) => {
    const id: string | number = args.id;
    void id;
    const rows = await runner("User").fetch({ target: ["age"], ctx });
    const age: number = rows[0].age;
    // @ts-expect-error context remains typed in the operation's runner
    runner("User").fetch({ target: ["age"], ctx: { tenant: 1 } });
    // @ts-expect-error argument must exist
    void args.missing;
    return age;
  },
});
app.mutation("wrong", {
  type: gql.type("Int"),
  // @ts-expect-error return type must match declared operation type
  resolve: () => "wrong",
});
app.query("date", {
  type: app.definition.type("Timestamp"),
  args: { value: gql.type(Timestamp) },
  resolve: ({ args }) => {
    const date: Date = args.value;
    return date;
  },
});
app.query("badDate", {
  type: app.definition.type("Timestamp"),
  // @ts-expect-error custom value type is retained by the root registry
  resolve: () => "wrong",
});

export function subscriptionTypes() {
  const app = createKataori({ entities: {} });
  app.subscription("numbers", {
    type: gql.type("Int"),
    args: { from: gql.type("Int") },
    async *subscribe({ args }) {
      yield args.from + 1;
    },
  });
  app.subscription("invalid", {
    type: gql.type("Int"),
    // @ts-expect-error GraphQL Int events must be numbers
    async *subscribe() {
      yield "hello";
    },
  });
  // @ts-expect-error subscribe must return an asynchronous stream
  app.subscription("noStream", { type: gql.type("Int"), subscribe: () => 1 });
}
