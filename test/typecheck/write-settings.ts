import {
  createKataori,
  EntityBuilder,
  gql,
  type TimestampOptions,
} from "@kataori/entity";

const context = (_: unknown) => ({ tenantId: "tenant", userId: 1 });
const timestamps: TimestampOptions = {
  createdAt: "created",
  updatedAt: false,
  now: () => new Date(),
};
const User = new EntityBuilder("User", "users", "id")
  .contextColumn("tenant", "tenant_id", context, (ctx) => ctx.tenantId)
  .timestamps(timestamps)
  .write({
    create: (data: { name: string }) => data,
    update: (data: { name?: string }) => data,
  })
  .addColumn("id", gql.type("Int"), Number)
  .addColumn("name", gql.type("String"), String)
  .defaultSelection(["id", "name"])
  .build();
const app = createKataori({ entities: { User }, context });
void app.run({ tenantId: "x", userId: 1 }, async () => {
  await app.runner("User").create({ data: { name: "A" } });
  const user = await app.runner("User").findByIdOrThrow(1);
  const name: string = user.name;
  void name;
  // @ts-expect-error write input is still inferred
  await app.runner("User").create({ data: { name: 1 } });
  // @ts-expect-error primary key type survives settings
  await app.runner("User").findById("1");
});
new EntityBuilder("X", "x", "id")
  // @ts-expect-error unknown context field
  .contextColumn("tenant", "tenant", context, (ctx) => ctx.missing);
new EntityBuilder("X", "x", "id")
  // @ts-expect-error null is not a context binding value
  .contextColumn("tenant", "tenant", context, () => null);
new EntityBuilder("X", "x", "id")
  // @ts-expect-error context binding must be synchronous
  .contextColumn("tenant", "tenant", context, async (ctx) => ctx.tenantId);
new EntityBuilder("X", "x", "id")
  // @ts-expect-error clock must be synchronous and return Date
  .timestamps({ now: () => "2026-01-01" });
