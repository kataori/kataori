import { QExpr as qe } from "@kataori/db";
import { vi } from "vitest";
import { createQueryRunner, EntityBuilder, gql } from "../index.js";

const getDbClient = vi.fn();

const User = new EntityBuilder("User", "users", "id")
  .addColumn("id", gql.type("Int"), Number)
  .build();

test.each(["mysql", "postgres"] as const)(
  "%s count/exists apply parsed context, alias, where and scopes without loading fields",
  async (dialect) => {
    const parse = vi.fn(() => ({ tenant: 7 }));
    const scope = vi.fn(({ ctx, field }) =>
      qe.eq(field("tenant"), qe.value(ctx.tenant)),
    );
    const decode = vi.fn(Number);
    const User = new EntityBuilder("User", "users", ["tenant", "id"])
      .scope("tenant", parse, scope)
      .softDelete()
      .addColumn("id", gql.type("Int"), decode)
      .build();
    const rawQuery = vi
      .fn()
      .mockResolvedValueOnce([["3"]])
      .mockResolvedValueOnce([[1]]);
    const context = vi.fn(() => ({ tenant: 7 }));
    const runner = createQueryRunner(
      { User },
      { context, client: { dialect, rawQuery, rawCommand: vi.fn() } },
    );
    const where = vi.fn(({ field }) => qe.eq(field("name"), qe.value("Alice")));
    const args = {
      entity: "User" as const,
      ctx: { tenant: 0 },
      alias: "u",
      where,
    };
    await expect(runner(args.entity).count(args)).resolves.toBe(3);
    await expect(runner(args.entity).exists(args)).resolves.toBe(true);
    const quote = dialect === "mysql" ? "`" : '"';
    const col = (name: string) => `${quote}u${quote}.${quote}${name}${quote}`;
    const countSQL = rawQuery.mock.calls[0][0];
    const existsSQL = rawQuery.mock.calls[1][0];
    expect(countSQL).toMatch(/^SELECT COUNT\(\*\) FROM /);
    expect(countSQL).not.toMatch(/LIMIT|JOIN|ORDER BY/);
    expect(existsSQL).toMatch(/^SELECT 1 FROM /);
    expect(existsSQL).toMatch(/LIMIT 1$/);
    for (const sql of [countSQL, existsSQL].map((s: string) =>
      s.replace(/\s+/g, " "),
    )) {
      expect(sql).toContain(`${col("tenant")} = 7`);
      expect(sql).toContain(`${col("deleted_at")} IS NULL`);
      expect(sql).toContain(
        `${col("name")} = ${dialect === "postgres" ? "E" : ""}'Alice'`,
      );
    }
    expect(context).toHaveBeenCalledTimes(2);
    expect(where).toHaveBeenCalledTimes(2);
    expect(scope).toHaveBeenCalledTimes(2);
    expect(decode).not.toHaveBeenCalled();
    expect(
      rawQuery.mock.calls.every(([, options]) => options.rowsAsArray),
    ).toBe(true);
  },
);

test.each([
  0,
  "0",
  3,
  "3",
  3n,
  Number.MAX_SAFE_INTEGER,
  "9007199254740991",
  9007199254740991n,
])("count preserves the safe integer value %p", async (value) => {
  const runner = createQueryRunner(
    { User },
    {
      client: {
        rawQuery: vi.fn().mockResolvedValue([[value]]),
        rawCommand: vi.fn(),
      },
    },
  );
  await expect(runner("User").count({})).resolves.toBe(Number(value));
});

test.each([
  null,
  undefined,
  true,
  "",
  " ",
  "3.5",
  "1e3",
  -1,
  1.5,
  NaN,
  Infinity,
  9007199254740992,
  "9007199254740993",
  9007199254740993n,
])("count rejects invalid or unsafe results %p", async (value) => {
  const runner = createQueryRunner(
    { User },
    {
      client: {
        rawQuery: vi.fn().mockResolvedValue([[value]]),
        rawCommand: vi.fn(),
      },
    },
  );
  await expect(runner("User").count({})).rejects.toThrow(
    "non-negative safe integer",
  );
});

test("count rejects a missing aggregate row; exists returns false for no rows", async () => {
  const rawQuery = vi.fn().mockResolvedValue([]);
  const runner = createQueryRunner(
    { User },
    { client: { rawQuery, rawCommand: vi.fn() } },
  );
  await expect(runner("User").exists({})).resolves.toBe(false);
  await expect(runner("User").count({})).rejects.toThrow("safe integer");
  rawQuery.mockResolvedValue([[1], [2]]);
  await expect(runner("User").count({})).rejects.toThrow("safe integer");
});

test.each(["count", "exists"] as const)(
  "%s respects selective scopes without persisting disabled state",
  async (method) => {
    const tenant = vi.fn(() => qe.eq(qe.field("t0", "tenant"), qe.value(7)));
    const anonymous = vi.fn(() => qe.eq(qe.field("t0", "active"), qe.value(1)));
    const User = new EntityBuilder("User", "users", "id")
      .scope("tenant", tenant)
      .scope(anonymous)
      .softDelete()
      .addColumn("id", gql.type("Int"), Number)
      .build();
    const rawQuery = vi.fn().mockResolvedValue([[1]]);
    const runner = createQueryRunner(
      { User },
      { client: { rawQuery, rawCommand: vi.fn() } },
    );
    await runner("User")[method]({
      scopes: { disable: ["softDelete"] },
    });
    expect(rawQuery.mock.calls[0][0]).not.toContain("deleted_at");
    expect(rawQuery.mock.calls[0][0]).toContain("tenant");
    expect(rawQuery.mock.calls[0][0]).toContain("active");
    await runner("User")[method]({
      scopes: false,
      where: qe.eq(qe.field("t0", "id"), qe.value(2)),
    });
    expect(rawQuery.mock.calls[1][0]).not.toMatch(/tenant|deleted_at|active/);
    expect(rawQuery.mock.calls[1][0]).toMatch(/`id`\s+= 2/);
    expect(tenant).toHaveBeenCalledTimes(1);
    expect(anonymous).toHaveBeenCalledTimes(1);
    await runner("User")[method]({});
    expect(rawQuery.mock.calls[2][0]).toContain("deleted_at");
    expect(tenant).toHaveBeenCalledTimes(2);
  },
);

test.each(["count", "exists"] as const)(
  "%s validates before querying and propagates failures",
  async (method) => {
    const rawQuery = vi.fn().mockResolvedValue([[1]]);
    const provider = vi.fn(async () => ({ rawQuery, rawCommand: vi.fn() }));
    const context = (v: unknown) => {
      if (v !== "valid") throw new Error("invalid ctx");
      return v;
    };
    const runner = createQueryRunner({ User }, { client: provider, context });
    await expect(runner("User")[method]({ ctx: "bad" })).rejects.toThrow(
      "invalid ctx",
    );
    await expect(
      runner("User")[method]({
        ctx: "valid",
        where: () => undefined as never,
      }),
    ).rejects.toThrow("where must return");
    expect(provider).not.toHaveBeenCalled();
    expect(() => runner("Missing" as never)).toThrow("Unknown entity");
    expect(rawQuery).not.toHaveBeenCalled();
    const Scoped = new EntityBuilder("Scoped", "scoped", "id")
      .scope(() => undefined as never)
      .addColumn("id", gql.type("Int"), Number)
      .build();
    await expect(
      createQueryRunner({ Scoped }, { client: provider })("Scoped")[method]({}),
    ).rejects.toThrow("Scope for Scoped");
    expect(rawQuery).not.toHaveBeenCalled();
    const error = new Error("database unavailable");
    rawQuery.mockRejectedValue(error);
    await expect(runner("User")[method]({ ctx: "valid" })).rejects.toBe(error);
  },
);

test("count/exists use the configured factory, scoped executor and explicit client", async () => {
  const rawQuery = vi.fn().mockResolvedValue([["2"]]);
  const client = { rawQuery, rawCommand: vi.fn() };
  vi.mocked(getDbClient).mockReturnValue(client as never);
  const runner = createQueryRunner({ User }, { client: getDbClient });
  await expect(runner("User").count({})).resolves.toBe(2);
  await expect(runner("User").exists({})).resolves.toBe(true);
  const tx = {
    rawQuery: vi.fn().mockResolvedValue([["0"]]),
    rawCommand: vi.fn(),
    commit: vi.fn(),
    rollback: vi.fn(),
  };
  const provider = vi.fn(async () => tx);
  const scoped = runner.withClient(provider);
  await expect(scoped("User").count({})).resolves.toBe(0);
  tx.rawQuery.mockResolvedValue([]);
  await expect(scoped("User").exists({})).resolves.toBe(false);
  expect(provider).toHaveBeenCalledTimes(2);
  expect(rawQuery).toHaveBeenCalledTimes(2);
  expect(tx.commit).not.toHaveBeenCalled();
  expect(tx.rollback).not.toHaveBeenCalled();
});
