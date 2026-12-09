import { QExpr } from "@kataori/db";
import { vi } from "vitest";
import { EntityBuilder } from "../builder/EntityBuilder.js";
import { GQLBuilder } from "../builder/GQLBuilder.js";
import { gql } from "../builder/gql.js";
import { createQueryRunner } from "./QueryRunner.js";

const getDbClient = vi.fn();

test("v2 retains array-row hydration and function/raw fields after merging the current DB client", async () => {
  const rawQuery = vi.fn().mockResolvedValue([[1, "Alice", "ALICE", 7]]);
  vi.mocked(getDbClient).mockReturnValue({ rawQuery } as never);
  vi.spyOn(console, "log").mockImplementation(() => {});
  const entity = new EntityBuilder("User", "users", "id")
    .addField("id", gql.type("Int"), () => ["id"])
    .addField("name", gql.type("String"), () => ["name"])
    .addField("upper", gql.type("String"), (_, alias) => [
      QExpr.fn("UPPER", [QExpr.field(alias, "name")]),
    ])
    .addField("fixed", gql.type("Int"), () => [QExpr.raw("7")])
    .build();
  const runner = createQueryRunner({ User: entity }, { client: getDbClient });
  await expect(
    runner("User").fetch({ target: ["id", "name", "upper", "fixed"] }),
  ).resolves.toEqual([{ id: 1, name: "Alice", upper: "ALICE", fixed: 7 }]);
  expect(rawQuery).toHaveBeenCalledWith(expect.stringContaining("UPPER("), {
    rowsAsArray: true,
  });
  expect(rawQuery.mock.calls[0][0]).toContain("FROM `users` `t0`");
});

test("hydrates entities defined with shorthand columns and a multi-column resolver", async () => {
  const rawQuery = vi.fn().mockResolvedValue([[1, "Alice", "Smith"]]);
  vi.mocked(getDbClient).mockReturnValue({ rawQuery } as never);
  vi.spyOn(console, "log").mockImplementation(() => {});
  const entity = new EntityBuilder("User", "users", "user_id")
    .addField("id", gql.type("ID"), "user_id")
    .addField("first", gql.type("String"))
    .addField(
      "fullName",
      gql.type("String"),
      ["first", "last"],
      ([first, last]) => `${first} ${last}`,
    )
    .build();
  await expect(
    createQueryRunner(new GQLBuilder().addEntity(entity).entities, {
      client: getDbClient,
    })("User").fetch({
      target: ["id", "first", "fullName"],
    }),
  ).resolves.toEqual([{ id: 1, first: "Alice", fullName: "Alice Smith" }]);
  expect(rawQuery).toHaveBeenCalledWith(
    "SELECT `t0`.`user_id`, `t0`.`first`, `t0`.`last` FROM `users` `t0`",
    { rowsAsArray: true },
  );
});

test("uses injected async clients and their dialect without the global client or SQL logging", async () => {
  const rawQuery = vi.fn().mockResolvedValue([[1]]);
  const client = {
    dialect: "postgres" as const,
    rawQuery,
    rawCommand: vi.fn(),
  };
  const provider = vi.fn(async () => client);
  const entity = new EntityBuilder("User", "users", "id")
    .addField("id", gql.type("Int"))
    .build();
  vi.mocked(getDbClient).mockClear();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const runner = createQueryRunner({ User: entity }, { client: provider });
  await expect(runner("User").fetch({ target: ["id"] })).resolves.toEqual([
    { id: 1 },
  ]);
  expect(rawQuery).toHaveBeenCalledWith('SELECT "t0"."id" FROM "users" "t0"', {
    rowsAsArray: true,
  });
  expect(provider).toHaveBeenCalledTimes(1);
  expect(getDbClient).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
  rawQuery.mockClear();
  await expect(
    runner("User").fetch({ target: ["id"], limit: 0 }),
  ).resolves.toEqual([]);
  expect(rawQuery).not.toHaveBeenCalled();
});

test("validates context before accessing a connection", async () => {
  const provider = vi.fn();
  const User = new EntityBuilder("User", "users", "id")
    .addField("id", gql.type("Int"))
    .build();
  const runner = createQueryRunner(
    { User },
    {
      client: provider,
      context: (): never => {
        throw new Error("Invalid tenant");
      },
    },
  );
  await expect(
    runner("User").fetch({ target: [], ctx: undefined as never }),
  ).rejects.toThrow("Invalid tenant");
  expect(provider).not.toHaveBeenCalled();
});

test("evaluates SQL expressions without page or batch predicates and only resolves selected parents", async () => {
  const resolve = vi.fn(([n]: unknown[]) => Number(n));
  const User = new EntityBuilder("User", "users", "id")
    .addField("id", gql.type("Int"))
    .addField(
      "total",
      gql.type("Int"),
      [QExpr.raw("COUNT(*) OVER ()")],
      resolve,
    )
    .addEntityField("children", "User", {
      array: true,
      condition: (p, c) =>
        QExpr.eq(QExpr.field(p, "id"), QExpr.field(c, "parent_id")),
    })
    .build();
  const rawQuery = vi
    .fn()
    .mockResolvedValueOnce([[2], [3]])
    .mockResolvedValueOnce([
      [1, 3, 10],
      [2, 3, 20],
      [3, 3, 30],
    ]);
  const runner = createQueryRunner(
    { User },
    { client: { rawQuery, rawCommand: vi.fn() }, batchSize: 1 },
  );
  await expect(
    runner("User").fetch({
      target: ["id", "total", { name: "children", fields: () => ["id"] }],
      limit: 2,
      offset: 1,
    }),
  ).resolves.toEqual([
    { id: 2, total: 3, children: [{ id: 20 }] },
    { id: 3, total: 3, children: [{ id: 30 }] },
  ]);
  expect(rawQuery).toHaveBeenCalledTimes(2);
  expect(rawQuery.mock.calls[1][0]).not.toMatch(/WHERE|LIMIT|OFFSET/);
  expect(resolve).toHaveBeenCalledTimes(2);
});

test("rejects invalid batch sizes and ambiguous grouped parent pagination before SQL", async () => {
  const rawQuery = vi.fn();
  const client = { rawQuery, rawCommand: vi.fn() };
  const User = new EntityBuilder("User", "users", "id")
    .addField("id", gql.type("Int"))
    .addEntityField("children", "User", {
      array: true,
      condition: (p, c) =>
        QExpr.eq(QExpr.field(p, "id"), QExpr.field(c, "parent_id")),
    })
    .build();
  for (const batchSize of [0, -1, 0.5, Infinity]) {
    await expect(
      createQueryRunner(
        { User },
        { client, batchSize },
      )("User").fetch({
        target: [],
      }),
    ).rejects.toThrow("batchSize");
  }
  await expect(
    createQueryRunner(
      { User },
      { client },
    )("User").fetch({
      target: [{ name: "children", fields: () => ["id"] }],
      limit: 1,
      having: QExpr.eq(QExpr.value(1), QExpr.value(1)),
    }),
  ).rejects.toThrow("GROUP BY/HAVING");
  expect(rawQuery).not.toHaveBeenCalled();
});
