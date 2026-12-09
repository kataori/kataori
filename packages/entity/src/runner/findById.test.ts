import { QExpr as qe } from "@kataori/db";
import { column } from "@kataori/db/schema";
import { vi } from "vitest";
import {
  createQueryRunner,
  EntityBuilder,
  EntityNotFoundError,
  gql,
} from "../index.js";
import { primaryKeyValues } from "../lookup.js";

function setup(dialect: "mysql" | "postgres" = "mysql") {
  const User = new EntityBuilder("User", "users", "user_id")
    .addColumn("id", gql.type("Int"), Number, "user_id")
    .addColumn("name", gql.type("String"), String)
    .scope("tenant", ({ ctx, field }) =>
      qe.eq(field("tenant_id"), qe.value((ctx as { tenant: number }).tenant)),
    )
    .softDelete()
    .defaultSelection(["id", "name"])
    .build();
  const rawQuery = vi.fn().mockResolvedValue([[7, "Alice"]]);
  const provider = vi.fn(async () => ({
    dialect,
    rawQuery,
    rawCommand: vi.fn(),
  }));
  const users = createQueryRunner(
    { User },
    { client: provider, context: (_raw: unknown) => ({ tenant: 3 }) },
  )("User");
  return { User, users, rawQuery, provider };
}

test.each(["mysql", "postgres"] as const)(
  "%s finds by the DB key with scopes, alias, default fields and explicit override",
  async (dialect) => {
    const { users, rawQuery } = setup(dialect);
    expect(
      await users.findById(7, { ctx: { tenant: 3 }, alias: "selected" }),
    ).toEqual({ id: 7, name: "Alice" });
    const sql = rawQuery.mock.calls[0][0].replace(/[`"\s]+/g, " ");
    expect(sql).toMatch(/selected . user_id = 7/);
    expect(sql).toMatch(/tenant_id = 3/);
    expect(sql).toMatch(/deleted_at IS NULL/);
    expect(sql).toMatch(/LIMIT 1/);
    rawQuery.mockResolvedValue([["Alice", 7]]);
    expect(
      await users.findByIdOrThrow(7, {
        ctx: { tenant: 3 },
        target: ["name"],
        scopes: { disable: ["softDelete"] },
      }),
    ).toEqual({ name: "Alice" });
    expect(rawQuery.mock.calls[1][0]).not.toContain("deleted_at");
    expect(rawQuery.mock.calls[1][0]).toContain("tenant_id");
    rawQuery.mockResolvedValue([[7, "Alice"]]);
    await users.findById(7, { ctx: { tenant: 3 }, scopes: false });
    expect(rawQuery.mock.calls[2][0]).not.toContain("tenant_id");
    expect(rawQuery.mock.calls[2][0]).toContain("user_id");
  },
);

test("missing rows return null or EntityNotFoundError; SQL errors propagate", async () => {
  const { users, rawQuery } = setup();
  rawQuery.mockResolvedValue([]);
  expect(await users.findById(8, { ctx: { tenant: 3 } })).toBeNull();
  await expect(
    users.findByIdOrThrow(8, { ctx: { tenant: 3 } }),
  ).rejects.toBeInstanceOf(EntityNotFoundError);
  const error = new Error("db unavailable");
  rawQuery.mockRejectedValue(error);
  await expect(users.findById(8, { ctx: { tenant: 3 } })).rejects.toBe(error);
});

test.each([
  null,
  undefined,
  NaN,
  Infinity,
  9007199254740992,
  {},
  [],
  new Date("invalid"),
])("invalid key %p fails before client acquisition", async (id) => {
  const { users, provider } = setup();
  await expect(
    users.findById(id as never, { ctx: { tenant: 3 } }),
  ).rejects.toThrow();
  expect(provider).not.toHaveBeenCalled();
});

test("a missing default requires target and lookup cannot accept where/pagination", async () => {
  const User = new EntityBuilder("User", "users", "id")
    .addColumn("id", gql.type("Int"), Number)
    .build();
  const client = vi.fn();
  const users = createQueryRunner({ User }, { client })("User");
  await expect(users.findById(1, undefined as never)).rejects.toThrow(
    "requires target",
  );
  for (const options of [
    { target: ["id"], where: qe.raw("1=1") },
    { target: ["id"], offset: 1 },
    { target: ["id"], limit: 2 },
  ])
    await expect(users.findById(1, options as never)).rejects.toThrow(
      "only accepts",
    );
  expect(client).not.toHaveBeenCalled();
});

test("composite keys require every and only own DB-column component", () => {
  const E = new EntityBuilder("E", "e", ["tenant_id", "id"])
    .addField("value", gql.type("String"))
    .build();
  expect(
    primaryKeyValues(E, { tenant_id: "t", id: 9007199254740993n }),
  ).toEqual([
    ["tenant_id", "t"],
    ["id", "9007199254740993"],
  ]);
  for (const id of [
    1,
    { id: 1 },
    { tenant_id: "t", id: 1, extra: 2 },
    { tenant_id: "t", id: null },
    Object.create({ tenant_id: "t", id: 1 }),
    { tenant_id: "t", id: 1, [Symbol()]: 1 },
  ])
    expect(() => primaryKeyValues(E, id)).toThrow();
  for (const keys of [["id", "id"], ["t.id"], [""]])
    expect(() => primaryKeyValues({ ...E, idColumns: keys }, 1)).toThrow(
      "Primary key requires",
    );
});

test("decimal/bigint strings, buffers and dates retain precision and snapshot before async client acquisition", async () => {
  const E = new EntityBuilder("E", "e", ["amount", "token", "created"])
    .addField("value", gql.type("String"))
    .defaultSelection(["value"])
    .build();
  const token = Buffer.from("abc"),
    created = new Date("2020-01-01T00:00:00Z");
  const rawQuery = vi.fn().mockResolvedValue([["ok", 1, 2, 3]]);
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const runner = createQueryRunner(
    { E },
    {
      client: async () => {
        await gate;
        return { rawQuery, rawCommand: vi.fn() };
      },
    },
  );
  const request = runner("E").findById({
    amount: "9007199254740993.123456789012345678",
    token,
    created,
  });
  token.fill(0);
  created.setUTCFullYear(2030);
  resume();
  await request;
  const sql = rawQuery.mock.calls[0][0];
  expect(sql).toContain("9007199254740993.123456789012345678");
  expect(sql).toContain("616263");
  expect(sql).toContain("2020-01-01");
});

test("primary-key parsers and default selections are copied and preserved across builder operations", async () => {
  const parser = vi.fn((v: unknown) => {
    if (typeof v !== "bigint") throw new Error("bigint required");
    return v;
  });
  const parsers = { id: parser };
  const target: ["name"] = ["name"];
  const builder = new EntityBuilder("E", "e", "id")
    .primaryKey(parsers)
    .addColumn("name", gql.type("String"), String)
    .defaultSelection(target);
  const E = builder.build();
  target.push("bad" as never);
  parsers.id = vi.fn((_value: unknown) => 0n);
  builder.defaultSelection([]);
  expect(E.defaultSelection).toEqual(["name"]);
  expect(primaryKeyValues(E, 9007199254740993n)).toEqual([
    ["id", "9007199254740993"],
  ]);
  expect(parser).toHaveBeenCalledWith(9007199254740993n);
  expect(() => primaryKeyValues(E, "1")).toThrow("bigint required");
  const rows = vi.fn().mockResolvedValue([["Alice", 1]]);
  expect(
    await createQueryRunner(
      { E },
      { client: { rawQuery: rows, rawCommand: vi.fn() } },
    )("E").findById(1n),
  ).toEqual({ name: "Alice" });
});

test("default selection snapshots nested arrays and rejects cycles and invalid roots", () => {
  const Child = new EntityBuilder("Child", "children", "id")
    .addColumn("name", gql.type("String"), String)
    .build();
  const builder = new EntityBuilder("Parent", "parents", "id")
    .addColumn("id", gql.type("Int"), Number)
    .addEntityField("child", Child, { condition: () => qe.raw("1=1") });
  const fields: ["name"] = ["name"];
  const Parent = builder.defaultSelection([{ name: "child", fields }]).build();
  fields.push("bad" as never);
  const entry = Parent.defaultSelection![0];
  expect(typeof entry).toBe("object");
  if (typeof entry !== "string") expect(entry.fields({})).toEqual(["name"]);
  expect(() => builder.defaultSelection(["missing"] as never)).toThrow(
    "Unknown field",
  );
  const cycle: unknown[] = [];
  cycle.push({ name: "child", fields: cycle });
  expect(() => builder.defaultSelection(cycle as never)).toThrow(
    "finite selection",
  );
  expect(() => builder.primaryKey({ other: Number } as never)).toThrow(
    "every primary key",
  );
});

test("batch lookup validates every key before acquiring a client and skips an empty list", async () => {
  const { users, provider } = setup();
  const ctx = { tenant: 3 };
  await expect(users.findByIds([], { ctx })).resolves.toEqual([]);
  await expect(users.findByIds([1, null as never], { ctx })).rejects.toThrow();
  expect(provider).not.toHaveBeenCalled();
});

test("batch lookup chunks distinct keys and restores positions without exposing the key", async () => {
  const { User, rawQuery, provider } = setup();
  const users = createQueryRunner(
    { User },
    { client: provider, batchSize: 2 },
  )("User");
  rawQuery
    .mockResolvedValueOnce([
      ["B", 2, 1],
      ["A", 1, 0],
    ])
    .mockResolvedValueOnce([]);
  expect(
    await users.findByIds([1, 2, 2, 3], {
      target: ["name"],
      ctx: { tenant: 3 },
    }),
  ).toEqual([{ name: "A" }, { name: "B" }, { name: "B" }, null]);
  expect(rawQuery.mock.calls[0][0]).toContain("ORDER BY request.slot");
  expect(rawQuery).toHaveBeenCalledTimes(2);
});

test("changing a key binding preserves built entities and unrelated UUID columns", () => {
  const builder = new EntityBuilder("Sample", "samples", "id", [
    "owner",
  ]).addColumn("label", gql.type("String"), String);
  const integer = builder.primaryKey({ id: column.integer() }).build();
  const uuid = builder.primaryKey({ id: column.uuid() }).build();
  const amount = builder.primaryKey({ id: column.decimal(18, 4) }).build();
  expect(integer.integerKeyColumns).toEqual(["id"]);
  expect(integer.uuidColumns).toEqual(["owner"]);
  expect(uuid.uuidColumns).toEqual(["owner", "id"]);
  expect(amount.uuidColumns).toEqual(["owner"]);
  expect(amount.integerKeyColumns).toEqual([]);
  expect(primaryKeyValues(integer, 2)).toEqual([["id", 2]]);
  expect(() => primaryKeyValues(integer, "2")).toThrow();
  expect(() =>
    builder.primaryKey({ id: column.array(column.integer()) } as never),
  ).toThrow("scalar");
  expect(primaryKeyValues(builder.build(), "1.2300")).toEqual([
    ["id", "1.2300"],
  ]);
});
