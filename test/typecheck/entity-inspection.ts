import { QExpr as qe } from "@kataori/db";
import {
  createQueryRunner,
  EntityBuilder,
  type EntityFilterArgs,
  gql,
} from "../../packages/entity/src/index.js";

export async function inspectEntities() {
  const User = new EntityBuilder("User", "users", "id")
    .addColumn("id", gql.type("Int"), Number)
    .build();
  const runner = createQueryRunner(
    { User },
    { context: (_raw: unknown) => ({ tenant: 1 }) },
  );
  const filter: EntityFilterArgs<
    { User: typeof User },
    "User",
    { tenant: number }
  > = {
    ctx: { tenant: 1 },
    scopes: { disable: ["softDelete"] },
    where: ({ ctx, field }) => qe.eq(field("tenant"), qe.value(ctx.tenant)),
  };
  const count: number = await runner("User").count(filter);
  const exists: boolean = await runner("User").exists(filter);
  void [count, exists];
  // @ts-expect-error context is mandatory
  runner("User").count({});
  // @ts-expect-error context is mandatory
  runner("User").exists({});
  // @ts-expect-error unknown entity
  runner("Missing").count({ ctx: { tenant: 1 } });
  // @ts-expect-error unknown entity
  runner("Missing").exists({ ctx: { tenant: 1 } });
  // @ts-expect-error count has no field projection
  runner("User").count({ ...filter, target: ["id"] });
  // @ts-expect-error exists has no pagination
  runner("User").exists({ ...filter, offset: 1 });
  // @ts-expect-error count describes the entire matching set
  runner("User").count({ ...filter, limit: 1 });
  runner("User").count({
    ...filter,
    // @ts-expect-error grouping is not a root-row count
    groupBy: { cols: [qe.field("t0", "id")] },
  });
  // @ts-expect-error wrong context type
  runner("User").exists({ ctx: { tenant: "1" } });
  runner("User").exists({
    ...filter,
    where: ({ ctx, field }) =>
      // @ts-expect-error where context retains exact type
      qe.eq(field("tenant"), qe.value(ctx.missing)),
  });
  const untyped = createQueryRunner({ User });
  await untyped("User").count({});
  await untyped("User").exists({});
}
