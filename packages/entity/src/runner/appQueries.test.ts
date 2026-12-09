import { QExpr as qe } from "@kataori/db";
import { vi } from "vitest";
import {
  createQueryRunner,
  EntityBuilder,
  EntityNotFoundError,
  gql,
} from "../index.js";

const User = new EntityBuilder("User", "users", "id")
  .addColumn("id", gql.type("Int"), Number)
  .build();

function setup() {
  const rawQuery = vi.fn().mockResolvedValue([[7]]);
  const client = { rawQuery, rawCommand: vi.fn() };
  return { rawQuery, client, runner: createQueryRunner({ User }, { client }) };
}

test("single queries force a one-parent limit and preserve filtering, alias, sorting and offset", async () => {
  const { runner, rawQuery } = setup();
  const args = {
    entity: "User" as const,
    target: runner("User").select(["id"]),
    alias: "u",
    where: qe.eq(qe.field("u", "id"), qe.value(7)),
    sort: [qe.sort(qe.field("u", "id"), "DESC")],
    offset: 2,
  };
  expect(rawQuery).not.toHaveBeenCalled();
  await expect(runner(args.entity).fetchOne(args)).resolves.toEqual({ id: 7 });
  const sql = rawQuery.mock.calls[0][0];
  expect(sql).toContain("FROM `users` `u`");
  expect(sql).toContain("WHERE");
  expect(sql).toContain("ORDER BY `u`.`id` DESC");
  expect(sql).toContain("LIMIT 1");
  expect(sql).toContain("OFFSET 2");
  await expect(runner(args.entity).fetchOneOrThrow(args)).resolves.toEqual({
    id: 7,
  });
  rawQuery.mockResolvedValue([]);
  await expect(runner(args.entity).fetchOne(args)).resolves.toBeNull();
  const missing = await runner(args.entity)
    .fetchOneOrThrow(args)
    .catch((error: unknown) => error);
  expect(missing).toBeInstanceOf(EntityNotFoundError);
  expect(missing).toMatchObject({
    name: "EntityNotFoundError",
    code: "ENTITY_NOT_FOUND",
    entity: "User",
  });
});

test("single queries propagate SQL and decode failures rather than treating them as not found", async () => {
  const { runner, rawQuery } = setup();
  const failure = new Error("database unavailable");
  rawQuery.mockRejectedValue(failure);
  await expect(runner("User").fetchOneOrThrow({ target: ["id"] })).rejects.toBe(
    failure,
  );
  rawQuery.mockResolvedValue([["invalid-number"]]);
  await expect(runner("User").fetchOne({ target: ["id"] })).rejects.toThrow(
    "User.id",
  );
});

test("client scopes retain context validation and execution options without mutating the original", async () => {
  const columns = vi.fn(() => ["id"]);
  const Scoped = new EntityBuilder("Scoped", "scoped", "id")
    .addField("id", gql.type("Int"), columns, ([id]) => Number(id))
    .build();
  const parse = vi.fn((ctx: unknown): { tenant: string } => {
    if (
      !ctx ||
      typeof ctx !== "object" ||
      !("tenant" in ctx) ||
      typeof ctx.tenant !== "string"
    )
      throw new Error("tenant required");
    return { tenant: ctx.tenant.toUpperCase() };
  });
  const baseQuery = vi.fn().mockResolvedValue([[1]]);
  const scopedQuery = vi.fn().mockResolvedValue([[2]]);
  const provider = vi.fn(async () => ({
    rawQuery: scopedQuery,
    rawCommand: vi.fn(),
  }));
  const runner = createQueryRunner(
    { Scoped },
    { client: { rawQuery: baseQuery, rawCommand: vi.fn() }, context: parse },
  );
  const scoped = runner.withClient(provider);
  const args = {
    entity: "Scoped" as const,
    target: scoped("Scoped").select(["id"]),
    ctx: { tenant: "a" },
  };
  await expect(scoped(args.entity).fetchOneOrThrow(args)).resolves.toEqual({
    id: 2,
  });
  expect(baseQuery).not.toHaveBeenCalled();
  expect(columns).toHaveBeenLastCalledWith({ tenant: "A" }, "t0");
  expect(parse).toHaveBeenCalledTimes(1);
  await expect(runner(args.entity).fetchOne(args)).resolves.toEqual({ id: 1 });
  expect(provider).toHaveBeenCalledTimes(1);
  await expect(
    scoped(args.entity).fetchOne({ ...args, ctx: {} as never }),
  ).rejects.toThrow("tenant required");
  expect(provider).toHaveBeenCalledTimes(1);
  const invalid = createQueryRunner({ User }, { batchSize: 0 }).withClient(
    provider,
  );
  await expect(invalid("User").fetchOne({ target: ["id"] })).rejects.toThrow(
    "batchSize",
  );
});

test("select is reusable without a connection and rejects unknown own entity names", () => {
  const provider = vi.fn();
  const runner = createQueryRunner({ User }, { client: provider });
  const target = runner("User").select(["id"]);
  expect(target).toEqual(["id"]);
  expect(provider).not.toHaveBeenCalled();
  expect(() => runner("toString" as never).select([])).toThrow(
    "Unknown entity",
  );
});

test.each(["mysql", "postgres"] as const)(
  "%s pages in stable primary key order and looks ahead without counting",
  async (dialect) => {
    const rawQuery = vi.fn().mockResolvedValue([[1], [2], [3]]);
    const users = createQueryRunner(
      { User },
      { client: { dialect, rawQuery, rawCommand: vi.fn() } },
    )("User");
    const args = {
      target: users.select(["id"]),
      limit: 2,
      offset: 4,
      alias: "u",
    };
    await expect(users.fetchPage(args)).resolves.toEqual({
      items: [{ id: 1 }, { id: 2 }],
      hasNextPage: true,
    });
    expect(rawQuery.mock.calls[0][0].replace(/[`"]/g, "")).toContain(
      "ORDER BY u.id ASC LIMIT 3 OFFSET 4",
    );
    expect(rawQuery).toHaveBeenCalledTimes(1);
    rawQuery.mockResolvedValue([[1], [2]]);
    await expect(users.fetchPage(args)).resolves.toMatchObject({
      hasNextPage: false,
    });
    rawQuery.mockResolvedValue([]);
    await expect(users.fetchPage(args)).resolves.toEqual({
      items: [],
      hasNextPage: false,
    });
  },
);

test.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER])(
  "rejects invalid page limit %p before querying",
  async (limit) => {
    const { runner, rawQuery } = setup();
    await expect(
      runner("User").fetchPage({ target: ["id"], limit }),
    ).rejects.toThrow("Page limit");
    expect(rawQuery).not.toHaveBeenCalled();
  },
);

test("cursor pages reject invalid or incompatible tokens and options before querying", async () => {
  const { runner, rawQuery } = setup();
  const users = runner("User");
  const args = { target: users.select(["id"]), limit: 1 };
  rawQuery.mockResolvedValue([[1], [2]]);
  const { nextCursor } = await users.fetchCursorPage(args);
  expect(nextCursor).toEqual(expect.any(String));
  expect(rawQuery.mock.calls[0][0]).toMatch(/ORDER BY .* ASC LIMIT 2$/);
  rawQuery.mockClear();
  for (const options of [
    { after: "bad" },
    { after: "" },
    { after: Buffer.from("null").toString("base64url") },
    { after: nextCursor, direction: "DESC" },
    { offset: 0 },
    { sort: [] },
    { groupBy: {} },
    { having: {} },
    { lock: "FOR UPDATE" },
    { direction: "asc" },
    { limit: 0 },
  ]) {
    await expect(
      users.fetchCursorPage({ ...args, ...options } as never),
    ).rejects.toThrow();
  }
  const Other = new EntityBuilder("Other", "users", "id")
    .addColumn("id", gql.type("Int"), Number)
    .build();
  await expect(
    createQueryRunner(
      { Other },
      { client: { rawQuery, rawCommand: vi.fn() } },
    )("Other").fetchCursorPage({ ...args, after: nextCursor }),
  ).rejects.toThrow("Invalid page cursor");
  expect(rawQuery).not.toHaveBeenCalled();
});
