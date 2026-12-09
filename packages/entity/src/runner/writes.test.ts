import { QExpr as qe } from "@kataori/db";
import { vi } from "vitest";
import {
  createKataori,
  createQueryRunner,
  EntityBuilder,
  gql,
} from "../index.js";

const context = (raw: unknown) => {
  if (
    !raw ||
    typeof raw !== "object" ||
    !("tenant" in raw) ||
    typeof raw.tenant !== "number"
  )
    throw new Error("tenant required");
  return { tenant: raw.tenant };
};
const definition = () =>
  new EntityBuilder("User", "users", "id")
    .write(context, {
      create: (data: { name: string }, { ctx }) => {
        if (!data.name.trim()) throw new Error("name required");
        return { name: data.name.trim(), tenant_id: ctx.tenant };
      },
      update: (data: { name: string }) => ({ name: data.name }),
    })
    .scope("tenant", context, ({ ctx, field }) =>
      qe.eq(field("tenant_id"), qe.value(ctx.tenant)),
    )
    .softDelete()
    .addColumn("id", gql.type("Int"), Number);
const User = definition().build();
const where = ({
  field,
}: {
  field: (column: string) => ReturnType<typeof qe.field>;
}) => qe.eq(field("id"), qe.value(2));
const response = { insertId: 3, affectedRows: 1, changedRows: 1 };
function setup(dialect: "mysql" | "postgres" = "mysql") {
  const rawCommand = vi.fn().mockResolvedValue(response);
  const client = { dialect, rawCommand, rawQuery: vi.fn() };
  const runner = createQueryRunner({ User }, { client, context });
  return { client, runner, rawCommand };
}

test.each(["mysql", "postgres"] as const)(
  "%s create maps input/context and update combines scopes with where",
  async (dialect) => {
    const { runner, rawCommand } = setup(dialect);
    expect(
      await runner("User").create({
        ctx: { tenant: 7 },
        data: { name: " O'Reilly " },
      }),
    ).toBe(response);
    expect(rawCommand.mock.calls[0][0]).toMatch(/^INSERT INTO /);
    expect(rawCommand.mock.calls[0][0]).toContain("tenant_id");
    expect(rawCommand.mock.calls[0][0]).toContain("7");
    expect(
      await runner("User").updateWhere({
        ctx: { tenant: 7 },
        data: { name: "New" },
        where,
        alias: "u",
      }),
    ).toBe(response);
    const sql = rawCommand.mock.calls[1][0]
      .replace(/[`"\n\t]/g, "")
      .replace(/\s+/g, " ");
    expect(sql).toContain("UPDATE users AS u SET name =");
    expect(sql).toContain("u.id = 2");
    expect(sql).toContain("u.tenant_id = 7");
    expect(sql).toContain("u.deleted_at IS NULL");
  },
);

test("named scope override and all-scope override last for one update only", async () => {
  const { runner, rawCommand } = setup();
  const args = {
    entity: "User" as const,
    ctx: { tenant: 7 },
    data: { name: "New" },
    where,
  };
  await runner(args.entity).updateWhere({
    ...args,
    scopes: { disable: ["softDelete"] },
  });
  expect(rawCommand.mock.calls[0][0]).toContain("tenant_id");
  expect(rawCommand.mock.calls[0][0]).not.toContain("deleted_at");
  await runner(args.entity).updateWhere({ ...args, scopes: false });
  expect(rawCommand.mock.calls[1][0]).not.toContain("tenant_id");
  expect(rawCommand.mock.calls[1][0]).toContain("WHERE");
  await runner(args.entity).updateWhere(args);
  expect(rawCommand.mock.calls[2][0]).toContain("deleted_at");
});

test.each([undefined, null, () => undefined])(
  "missing update predicate %p fails before SQL",
  async (invalid) => {
    const { runner, rawCommand } = setup();
    await expect(
      runner("User").updateWhere({
        ctx: { tenant: 7 },
        data: { name: "New" },
        where: invalid as never,
      }),
    ).rejects.toThrow("update where");
    expect(rawCommand).not.toHaveBeenCalled();
  },
);

test.each([
  {},
  { x: undefined },
  { x: NaN },
  { x: Infinity },
  { x: {} },
  { x: [] },
  { x: new Date(NaN) },
  { "": 1 },
  { "u.id": 1 },
  [],
])("invalid update output %p cannot reach a client factory", async (values) => {
  const User = definition()
    .write({ update: (_data: { name: string }) => values as never })
    .build();
  const client = vi.fn();
  const runner = createQueryRunner({ User }, { client });
  await expect(
    runner("User").updateWhere({ data: { name: "New" }, where }),
  ).rejects.toThrow();
  expect(client).not.toHaveBeenCalled();
});

test("unknown entity, unavailable operation, context and mapper errors cannot execute SQL", async () => {
  const { runner, rawCommand } = setup();
  expect(() => runner("Missing" as "User")).toThrow("Unknown entity");
  await expect(
    runner("User").create({
      ctx: undefined as never,
      data: { name: "X" },
    }),
  ).rejects.toThrow("tenant required");
  await expect(
    runner("User").create({ ctx: { tenant: 7 }, data: { name: "" } }),
  ).rejects.toThrow("name required");
  const ReadOnly = new EntityBuilder("ReadOnly", "users", "id")
    .addColumn("id", gql.type("Int"), Number)
    .build();
  const reader = createQueryRunner(
    { ReadOnly },
    { client: { rawCommand, rawQuery: vi.fn() } },
  );
  await expect(
    reader("ReadOnly").create({ data: {} as never }),
  ).rejects.toThrow("does not define create");
  expect(rawCommand).not.toHaveBeenCalled();
});

test.each(["mysql", "postgres"] as const)(
  "%s default inserts and scalar snapshots preserve supported values",
  async (dialect) => {
    const { client, rawCommand } = setup(dialect);
    const Defaults = definition()
      .write({ create: (_data: undefined) => ({}) })
      .build();
    const runner = createQueryRunner({ User: Defaults }, { client });
    await runner("User").create({ data: undefined });
    expect(rawCommand.mock.calls[0][0]).toContain(
      dialect === "postgres" ? "DEFAULT VALUES" : "() VALUES ()",
    );
    const date = new Date("2020-01-01T00:00:00Z");
    const bytes = Buffer.from("hello");
    const Values = definition()
      .write({
        create: (_data: undefined) => ({
          amount: "9007199254740993.01",
          integer: 9007199254740993n,
          active: true,
          deleted: null,
          date,
          bytes,
        }),
      })
      .build();
    const scalarRunner = createQueryRunner(
      { User: Values },
      {
        client: async () => {
          date.setFullYear(2030);
          bytes.fill(0);
          return client;
        },
      },
    );
    await scalarRunner("User").create({ data: undefined });
    const sql = rawCommand.mock.calls[1][0];
    expect(sql).toContain("9007199254740993.01");
    expect(sql).toContain("9007199254740993");
    expect(sql).toContain("2020-01-01");
    expect(sql).toContain("68656c6c6f");
  },
);

test("async mapper, explicit client and ALS context work together", async () => {
  const { client } = setup();
  const parse = vi.fn(context);
  const app = createKataori({ entities: { User }, context: parse, client });
  const rawCommand = vi.fn().mockResolvedValue(response);
  await app.run({ tenant: 9 }, async () => {
    await app.runner
      .withClient({ rawCommand, rawQuery: vi.fn() })("User")
      .create({ data: { name: "New" } });
  });
  expect(parse).toHaveBeenCalledTimes(1);
  expect(rawCommand.mock.calls[0][0]).toContain("9");
  expect(client.rawCommand).not.toHaveBeenCalled();
  const Async = definition()
    .write({ create: async (data: { name: string }) => ({ name: data.name }) })
    .build();
  await createQueryRunner(
    { User: Async },
    { client },
  )("User").create({
    data: { name: "Async" },
  });
  expect(client.rawCommand).toHaveBeenCalledTimes(1);
});

test("built write definitions are independent and invalid handlers are rejected", () => {
  const builder = definition();
  const first = builder.build();
  const second = builder.build();
  expect(first.writes).not.toBe(second.writes);
  expect(() => builder.write({})).toThrow("requires create or update");
  expect(() => builder.write({ create: 1 as never })).toThrow(
    "must be a function",
  );
});

test("async mapper errors, scope errors and DB errors propagate without fallback", async () => {
  const { client, rawCommand } = setup();
  const failure = new Error("decode failed");
  const Invalid = definition()
    .write({
      create: async (_data: undefined) => {
        throw failure;
      },
    })
    .build();
  await expect(
    createQueryRunner(
      { User: Invalid },
      { client },
    )("User").create({
      data: undefined,
    }),
  ).rejects.toBe(failure);
  const Broken = definition()
    .scope("broken", () => undefined as never)
    .build();
  await expect(
    createQueryRunner(
      { User: Broken },
      { client },
    )("User").updateWhere({
      ctx: { tenant: 1 },
      data: { name: "X" },
      where,
    }),
  ).rejects.toThrow();
  expect(rawCommand).not.toHaveBeenCalled();
  rawCommand.mockRejectedValueOnce(failure);
  await expect(
    createQueryRunner(
      { User },
      { client },
    )("User").create({
      ctx: { tenant: 1 },
      data: { name: "X" },
    }),
  ).rejects.toBe(failure);
  expect(rawCommand).toHaveBeenCalledTimes(1);
});

test("create rejects invalid mapped values before opening a connection", async () => {
  const User = definition()
    .write({ create: (_data: undefined) => ({ name: undefined }) as never })
    .build();
  const client = vi.fn();
  await expect(
    createQueryRunner(
      { User },
      { client },
    )("User").create({
      data: undefined,
    }),
  ).rejects.toThrow("Invalid SQL parameter");
  expect(client).not.toHaveBeenCalled();
});

test("column checks validate mapped SQL column values for create, update and updateWhere", async () => {
  const failure = new Error("name is reserved");
  const check = vi.fn(
    async (value: unknown, { operation }: { operation: string }) => {
      if (value === "reserved") throw failure;
      return operation === "create" ? value === "new" : value !== null;
    },
  );
  type Input = { name?: string | null; active?: boolean };
  const map = (input: Input) => ({
    ...(input.name === undefined
      ? {}
      : { display_name: input.name?.trim() ?? null }),
    ...(input.active === undefined ? {} : { active: input.active }),
  });
  const User = new EntityBuilder("User", "users", "id")
    .addColumn("name", gql.type("String"), String, {
      column: "display_name",
      check,
    })
    .write({ create: map, update: map })
    .build();
  const { client } = setup();
  const users = createQueryRunner({ User }, { client })("User");
  await users.create({ data: { name: " new " } });
  expect(check).toHaveBeenLastCalledWith(
    "new",
    expect.objectContaining({ operation: "create" }),
  );
  await users.update({ data: { id: 1, active: true } });
  expect(check).toHaveBeenCalledTimes(1);
  await expect(
    users.updateWhere({ where, data: { name: null } }),
  ).rejects.toMatchObject({ extensions: { code: "BAD_USER_INPUT" } });
  await expect(
    users.update({ data: { id: 1, name: "reserved" } }),
  ).rejects.toBe(failure);
  expect(client.rawCommand).toHaveBeenCalledTimes(2);
});

test("entity checks see only mapped DB values, in registration order, after column checks", async () => {
  type Range = { min: number; max: number };
  const calls: string[] = [];
  const failure = new Error("inverted range");
  const Range = new EntityBuilder("Range", "ranges", "id")
    .addColumn("min", gql.type("Int"), Number, {
      check: (value) => {
        calls.push("column");
        return typeof value === "number" && value >= 0;
      },
    })
    .check(async ({ min, max }, { operation, ctx }) => {
      calls.push(operation);
      expect(ctx).toEqual({ tenant: 7 });
      if (typeof min !== "number" || typeof max !== "number" || min > max)
        throw failure;
      return true;
    })
    .check(() => {
      calls.push("last");
      return true;
    })
    .write({ create: (input: Range) => input, update: (input: Range) => input })
    .build();
  const { client } = setup();
  const ranges = createQueryRunner({ Range }, { client, context })("Range");
  const ctx = { tenant: 7 };
  await ranges.create({ ctx, data: { min: 1, max: 3 } });
  await expect(
    ranges.updateWhere({ ctx, where, data: { min: 3, max: 1 } }),
  ).rejects.toBe(failure);
  await expect(
    ranges.create({ ctx, data: { min: -1, max: 1 } }),
  ).rejects.toMatchObject({ extensions: { code: "BAD_USER_INPUT" } });
  expect(calls).toEqual([
    "column",
    "create",
    "last",
    "column",
    "update",
    "column",
  ]);
  expect(client.rawCommand).toHaveBeenCalledTimes(1);
  expect(client.rawQuery).not.toHaveBeenCalled();
});

test("getValues prefers mapped null and values without fetching, and rejects missing create values", async () => {
  const seen: unknown[] = [];
  const Range = new EntityBuilder("Range", "ranges", "id")
    .addColumn("floor", gql.type("Int"), Number, {
      column: "minimum",
      check: async (_value, { getValues }) => {
        const pair = await getValues("minimum", "maximum");
        seen.push(pair);
        return true;
      },
    })
    .write({
      create: (data: { minimum: number; maximum?: number | null }) => data,
      update: (data: { minimum: number; maximum: number | null }) => data,
    })
    .build();
  const { client } = setup();
  const range = createQueryRunner({ Range }, { client })("Range");
  await range.update({ data: { id: 1, minimum: 3, maximum: null } });
  await range.create({ data: { minimum: 1, maximum: 4 } });
  await expect(range.create({ data: { minimum: 1 } })).rejects.toMatchObject({
    extensions: { code: "BAD_USER_INPUT" },
  });
  expect(seen).toEqual([
    { minimum: 3, maximum: null },
    { minimum: 1, maximum: 4 },
  ]);
  expect(client.rawQuery).not.toHaveBeenCalled();
  expect(client.rawCommand).toHaveBeenCalledTimes(2);
});
