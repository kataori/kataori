import { QExpr as qe } from "@kataori/db";
import type {
  ConditionContext,
  EntityFilterArgs,
  EntityScope,
  OperationGuard,
  QueryScopes,
  QueryWhere,
} from "@kataori/entity";
import {
  aggregatePageStrategy,
  createKataori,
  createQueryRunner,
  EntityBuilder,
  EntityNotFoundError,
  fieldInput,
  GQLBuilder,
  gql,
} from "@kataori/entity";

export async function publicScopeTypes() {
  const parse = (_value: unknown) => ({ tenantId: 1 });
  type Context = ReturnType<typeof parse>;
  const scope: EntityScope<Context> = ({ ctx, field }) =>
    qe.eq(field("tenant_id"), qe.value(ctx.tenantId));
  const User = new EntityBuilder("User", "users", "id")
    .scope("tenant", parse, scope)
    .softDelete("removed_at")
    .addColumn("id", gql.type("Int"), Number)
    .build();
  const runner = createQueryRunner({ User }, { context: parse });
  const filter: EntityFilterArgs<{ User: typeof User }, "User", Context> = {
    ctx: { tenantId: 1 },
    where: ({ ctx, field }) =>
      qe.eq(field("tenant_id"), qe.value(ctx.tenantId)),
  };
  const count: number = await runner("User").count(filter);
  const exists: boolean = await runner("User").exists(filter);
  void [count, exists];
  // @ts-expect-error public count requires validated context
  runner("User").count({});
  // @ts-expect-error public exists rejects unknown entities
  runner("Missing").exists({ ctx: { tenantId: 1 } });
  // @ts-expect-error public count excludes pagination
  runner("User").count({ ...filter, limit: 10 });
  const where: QueryWhere<Context> = ({
    ctx,
    field,
  }: ConditionContext<Context>) =>
    qe.eq(field("tenant_id"), qe.value(ctx.tenantId));
  const options: QueryScopes = { disable: ["softDelete"] as const };
  const result = await runner("User").fetchOne({
    ctx: { tenantId: 1 },
    target: ["id"],
    scopes: options,
    where,
  });
  const id: number | undefined = result?.id;
  const all = await runner("User").fetch({
    ctx: { tenantId: 1 },
    target: ["id"],
    scopes: { disable: ["softDelete"] },
  });
  const required = await runner("User").fetchOneOrThrow({
    ctx: { tenantId: 1 },
    target: ["id"],
    scopes: { disable: ["softDelete"] },
  });
  const ids: number[] = [all[0].id, required.id];
  void ids;
  void id;
  new EntityBuilder("Wrong", "users", "id").scope("tenant", parse, ({ ctx }) =>
    // @ts-expect-error public scope parser result must be respected
    qe.eq(qe.field("t0", "id"), qe.value(ctx.nope)),
  );
  // @ts-expect-error where context is required on the public runner
  runner("User").fetch({ target: ["id"], where, scopes: false });
  createKataori({ entities: { User }, context: parse }).entityQueryOne("user", {
    entity: "User",
    query: () => ({
      scopes: { disable: ["softDelete"] },
      where: ({ ctx, field }) =>
        qe.eq(field("tenant_id"), qe.value(ctx.tenantId)),
    }),
  });
}

export function publicOperationHooks() {
  const canRead: OperationGuard<{ userId: number }, { id: number }> = ({
    params,
    ctx,
  }) => params.id === ctx.userId;
  const app = createKataori({
    entities: {},
    context: (_v: unknown) => ({ userId: 1 }),
  });
  app.query("parsed", {
    type: gql.type("Int"),
    args: { id: gql.type("ID") },
    decode: async ({ id }) => ({ id: Number(id), label: String(id) }),
    check: ({ params }) => Number.isSafeInteger(params.id),
    guards: [({ ctx }) => ctx.userId > 0, canRead],
    resolve: ({ params, args }) => {
      const id: number = params.id;
      const label: string = params.label;
      const raw: string | number = args.id;
      // @ts-expect-error public decoded params retain their own type
      const wrong: string = params.id;
      void [raw, wrong, label];
      return id;
    },
  });
  app.mutation("save", {
    type: gql.type("String"),
    args: { date: gql.type("String") },
    decode: ({ date }) => new Date(date),
    check: ({ params }) => Number.isFinite(params.getTime()),
    guards: [({ ctx }) => ctx.userId > 0],
    resolve: ({ params }) => params.toISOString(),
  });
  app.query("invalidGuard", {
    type: gql.type("Int"),
    resolve: () => 1,
    // @ts-expect-error guards must explicitly return a boolean
    guards: [() => undefined],
  });
}

export async function publicAsyncContext() {
  const User = new EntityBuilder("User", "users", "id")
    .addColumn("id", gql.type("Int"), Number)
    .build();
  const app = createKataori({
    entities: { User },
    context: (_raw: unknown) => ({ tenant: 1 }),
  });
  const result: number = await app.run({ tenant: 1 }, () =>
    app.transaction(async () => {
      const ctx: { tenant: number } = app.getContext();
      const count: number = await app.runner("User").count({});
      const result = await app.db
        .command`UPDATE users SET tenant = ${ctx.tenant}`;
      const changed: number = result.affectedRows;
      const client = await app.getClient();
      await app.runner.withClient(client)("User").exists({});
      void changed;
      return count;
    }),
  );
  void result;
  // @ts-expect-error published context remains typed
  app.run({ tenant: "bad" }, () => 1);
  // @ts-expect-error published selection remains precise
  app.runner("User").fetch({ target: ["missing"] });
}

/** Verifies the emitted package declarations, rather than a source-path import. */
export async function publicV2Types() {
  const Timestamp = gql.defineType(
    { name: "Timestamp", type: "scalar" },
    (value): value is Date =>
      value instanceof Date && Number.isFinite(value.getTime()),
  );
  const schema = new GQLBuilder().addType(Timestamp);
  const User = new EntityBuilder("User", "users", "id")
    .addComputedField(
      "age",
      gql.type("Int"),
      [fieldInput.column("age", Number)],
      ([age]) => age,
    )
    .addComputedField(
      "createdAt",
      schema.type("Timestamp"),
      [],
      () => new Date(),
    )
    .build();
  const runner = createQueryRunner(schema.addEntity(User).entities);
  const target = runner("User").select(["age", "createdAt"]);
  const client = {
    rawQuery: async () => [],
    rawCommand: async () => ({ insertId: 0, affectedRows: 0, changedRows: 0 }),
  };
  const single = await runner.withClient(client)("User").fetchOne({ target });
  const cursorArgs: import("@kataori/entity").FetchCursorPageArgs<
    { User: typeof User },
    "User",
    typeof target
  > = {
    target,
    limit: 2,
    aggregatePageStrategy: aggregatePageStrategy.childIndex,
  };
  const strategy: import("@kataori/entity").AggregatePageStrategy =
    aggregatePageStrategy.standard;
  void strategy;
  runner("User").fetchCursorPage({
    ...cursorArgs,
    // @ts-expect-error unsupported aggregate page strategy
    aggregatePageStrategy: "automatic",
  });
  const page = await runner
    .withClient(client)("User")
    .fetchCursorPage(cursorArgs);
  const cursor: string | null = page.nextCursor;
  const pageDate: Date = page.items[0].createdAt;
  void [cursor, pageDate];
  const singleDate: Date | undefined = single?.createdAt;
  const required = await runner
    .withClient(async () => client)("User")
    .fetchOneOrThrow({ target });
  const requiredAge: number = required.age;
  const code: "ENTITY_NOT_FOUND" = new EntityNotFoundError("User").code;
  void [singleDate, requiredAge, code];
  // @ts-expect-error fixed single-parent limit is not configurable
  runner("User").fetchOne({ target, limit: 2 });
  new EntityBuilder("Column", "columns", "id").addColumn(
    "name",
    gql.type("String"),
    String,
  );
  new EntityBuilder("BadColumn", "columns", "id").addColumn(
    "name",
    gql.type("String"),
    // @ts-expect-error published column parsers must match GraphQL values
    Number,
  );
  const result = await runner("User").fetch({
    target: ["age", "createdAt"],
  });
  const age: number = result[0].age;
  const timestamp: Date = result[0].createdAt;
  void [age, timestamp];
  new EntityBuilder("Bad", "bad", "id").addComputedField(
    "createdAt",
    schema.type("Timestamp"),
    [],
    // @ts-expect-error published custom type rejects non-Date resolver results
    () => "today",
  );
  // @ts-expect-error public declarations retain exact field names
  runner("User").fetch({ target: ["missing"] });
  // @ts-expect-error public declarations retain resolver return values
  const wrong: string = result[0].age;
  void wrong;
  const app = createKataori({ entities: { User }, types: [Timestamp] });
  app.entityQueryOne("user", { entity: "User" });
  // @ts-expect-error published single GraphQL query rejects unknown entities
  app.entityQueryOne("wrong", { entity: "Missing" });
  app.entityQuery("users", {
    entity: "User",
    args: { limit: gql.type("Int", false, true) },
    query: ({ args }) => ({ limit: args.limit ?? 10 }),
  });
  app.query("echo", {
    type: gql.type("Int"),
    args: { value: gql.type("Int") },
    resolve: ({ args }) => args.value,
  });
  // @ts-expect-error published app preserves registered entity names
  app.entityQuery("missing", { entity: "Missing" });
}

export async function publicWriteTypes() {
  const User = new EntityBuilder("User", "users", "id")
    .write({
      create: (data: { name: string }) => ({ name: data.name }),
      update: (data: { name: string }) => ({ name: data.name }),
    })
    .addColumn("id", gql.type("Int"), Number)
    .build();
  const runner = createQueryRunner({ User });
  const result = await runner("User").create({ data: { name: "A" } });
  const affected: number = result.affectedRows;
  void affected;
  await runner("User").updateWhere({
    data: { name: "B" },
    where: ({ field }) => qe.eq(field("id"), qe.value(1)),
  });
  // @ts-expect-error published write input must match definition
  await runner("User").create({ data: { name: 1 } });
  await runner("User").update({ data: { id: 1, name: "B" } });
  // @ts-expect-error published update requires a primary key
  await runner("User").update({ data: { name: "B" } });
  // @ts-expect-error published updateWhere requires a caller predicate
  await runner("User").updateWhere({ data: { name: "C" } });
}

export async function publicNestedWriteTypes() {
  const Child = new EntityBuilder("Child", "children", "id")
    .write({
      create: (data: { label: string }) => data,
      update: (data: { label: string }) => data,
    })
    .addColumn("id", gql.type("Int"), Number)
    .build();
  const Parent = new EntityBuilder("Parent", "parents", "id")
    .write({
      create: (data: { label: string }) => data,
      update: (data: { label?: string }) => data,
    })
    .addColumn("id", gql.type("Int"), Number)
    .addEntityField("children", Child, {
      array: true,
      condition: (a, b) => qe.eq(qe.field(a, "id"), qe.field(b, "parent_id")),
      write: { owner: "child", columns: { id: "parent_id" } },
    })
    .build();
  const runner = createQueryRunner({ Parent, Child });
  await runner("Parent").create({
    data: { label: "P" },
    relations: { children: [{ create: { data: { label: "C" } } }] },
  });
  await runner("Parent").updateWhere({
    data: {},
    where: ({ field }) => qe.eq(field("id"), qe.value(1)),
    relations: {
      children: [
        {
          update: {
            data: { label: "N" },
            where: ({ field }) => qe.eq(field("id"), qe.value(2)),
          },
        },
      ],
    },
  });
  const nested: import("@kataori/entity").NestedWrites<
    { Parent: typeof Parent; Child: typeof Child },
    "Parent"
  > = {
    children: [
      {
        create: {
          // @ts-expect-error published child input retains its scalar type
          data: { label: 1 },
        },
      },
    ],
  };
  void nested;
}

export async function publicFindById() {
  const Child = new EntityBuilder("Child", "children", "id")
    .addColumn("title", gql.type("String"), String)
    .build();
  const Parent = new EntityBuilder("Parent", "parents", "id")
    .addColumn("id", gql.type("Int"), Number)
    .addEntityField("child", Child, { condition: () => qe.raw("1=1") })
    .defaultSelection(["id", { name: "child", fields: ["title"] }])
    .build();
  const users = createQueryRunner({ Parent, Child })("Parent");
  const result = await users.findByIdOrThrow(1);
  const exact: { id: number; child: { title: string } | null } = result;
  void exact;
  // @ts-expect-error published primary key retains number type
  users.findById("1");
  const selected = await users.findByIdOrThrow(1, { target: ["id"] });
  // @ts-expect-error explicit projection replaces the default
  selected.child;
}
