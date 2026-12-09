import { QExpr as qe } from "@kataori/db";
import {
  createKataori,
  createQueryRunner,
  EntityBuilder,
  gql,
  type QueryWhere,
} from "../../packages/entity/src/index.js";

type Context = { tenant: number };
const parse = (_value: unknown): Context => ({ tenant: 1 });
const User = new EntityBuilder("User", "users", "id")
  .scope("tenant", parse, ({ ctx, field }) => {
    const tenant: number = ctx.tenant;
    // @ts-expect-error context is inferred from the parser
    ctx.missing;
    return qe.eq(field("tenant"), qe.value(tenant));
  })
  .addColumn("id", gql.type("Int"), Number)
  .softDelete()
  .build();
const runner = createQueryRunner({ User }, { context: parse });

export async function entityScopeTypes() {
  const rows = await runner("User").fetch({
    ctx: { tenant: 1 },
    target: ["id"],
    scopes: { disable: ["softDelete"] },
    where: ({ ctx, field, alias }) => {
      const a: string = alias;
      const tenant: number = ctx.tenant;
      // @ts-expect-error typed where context
      ctx.nope;
      void a;
      return qe.eq(field("tenant"), qe.value(tenant));
    },
  });
  const id: number = rows[0].id;
  void id;
  const where: QueryWhere<Context> = ({ ctx, field }) =>
    qe.eq(field("tenant"), qe.value(ctx.tenant));
  await runner
    .withClient({
      rawQuery: async () => [],
      rawCommand: async () => ({
        insertId: 0,
        affectedRows: 0,
        changedRows: 0,
      }),
    })("User")
    .fetchOneOrThrow({
      ctx: { tenant: 1 },
      target: ["id"],
      scopes: { disable: ["softDelete"] },
      where,
    });
  // @ts-expect-error context remains required
  runner("User").fetch({ target: ["id"], where, scopes: false });
  runner("User").fetch({
    target: ["id"],
    ctx: { tenant: 1 },
    // @ts-expect-error a bare string is not a scope selection
    scopes: "all",
  });
  runner("User").fetchOne({
    target: ["id"],
    ctx: { tenant: 1 },
    // @ts-expect-error missing return cannot disable the condition
    where: () => undefined,
  });
  // @ts-expect-error scopes must return conditions
  new EntityBuilder("Bad", "bad", "id").scope("fixed", () => undefined);
  runner("User").fetch({
    target: ["id"],
    ctx: { tenant: 1 },
    // @ts-expect-error disabled scope names must be strings
    scopes: { disable: [1] },
  });
  new EntityBuilder("Fixed", "fixed", "id").scope("published", ({ field }) =>
    qe.eq(field("published"), qe.value(true)),
  );
  // @ts-expect-error scopes must return conditions
  new EntityBuilder("Bad", "bad", "id").scope("tenant", parse, () => undefined);
  const app = createKataori({ entities: { User }, context: parse });
  app.entityQuery("users", {
    entity: "User",
    query: () => ({
      scopes: { disable: ["softDelete"] },
      where: ({ ctx, field }) => {
        const tenant: number = ctx.tenant;
        return qe.eq(field("tenant"), qe.value(tenant));
      },
    }),
  });
  app.entityQueryOne("user", {
    entity: "User",
    query: () => ({
      scopes: { disable: ["softDelete"] },
      where: ({ ctx, field }) => {
        // @ts-expect-error GraphQL single where is also typed
        ctx.nope;
        return qe.eq(field("tenant"), qe.value(ctx.tenant));
      },
    }),
  });
}
