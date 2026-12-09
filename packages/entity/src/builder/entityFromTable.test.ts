import { qe } from "@kataori/db";
import { column, table } from "@kataori/db/schema";
import { vi } from "vitest";
import { createQueryRunner, entityFromTable, gql } from "../index.js";

test("a shared table supplies decoders and primary keys without exposing unselected columns", async () => {
  const users = table(
    "users",
    {
      id: column.bigint(),
      name: column.varchar(50),
      secret: column.text(),
      balance: column.decimal(38, 18).nullable(),
    },
    { primaryKey: ["id"] },
  );
  const User = entityFromTable("User", users, ["name", "balance"])
    .addField("greeting", gql.type("String"), "name", ([name]) => `Hi ${name}`)
    .defaultSelection(["name", "balance", "greeting"])
    .build();
  expect(Object.keys(User.fields)).toEqual(["name", "balance", "greeting"]);
  const rawQuery = vi
    .fn()
    .mockResolvedValue([
      ["Alice", "9007199254740993.123456789012345678", "Alice"],
    ]);
  const runner = createQueryRunner(
    { User },
    { client: { rawQuery, rawCommand: vi.fn() } },
  );
  const result: {
    name: string;
    balance: string | null;
    greeting: string;
  } | null = await runner("User").findById("9007199254740993");
  expect(result).toEqual({
    name: "Alice",
    balance: "9007199254740993.123456789012345678",
    greeting: "Hi Alice",
  });
  expect(rawQuery.mock.calls[0][0]).toContain("9007199254740993");
  rawQuery.mockResolvedValue([["Alice", 0.1, "Alice"]]);
  await expect(runner("User").findById("1")).rejects.toThrow("decimal");
  // biome-ignore lint/correctness/noConstantCondition: compile-time negative assertions only.
  if (false) {
    await runner("User").count({
      where: ({ field }) => qe.isNull(field("secret")),
    });
    await runner("User").count({
      // @ts-expect-error A computed output field is not a physical table column.
      where: ({ field }) => qe.isNull(field("greeting")),
    });
    entityFromTable("Scoped", users, ["name"]).scope(({ field }) =>
      // @ts-expect-error Scopes infer even the unselected columns from the same table.
      qe.isNull(field("secrett")),
    );
    // @ts-expect-error BIGINT keys use strings, including when the key is not exposed.
    await runner("User").findById(1);
    // @ts-expect-error A physical column is not automatically a public Entity field.
    await runner("User").fetch({ target: ["secret"] });
    // @ts-expect-error Only columns in the table may be selected.
    entityFromTable("Wrong", users, ["missing"]);
  }
});

test("composite keys retain all names and types; empty keys and duplicates are rejected", () => {
  const source = table(
    "memberships",
    { tenant: column.integer(), user: column.bigint() },
    { primaryKey: ["tenant", "user"] },
  );
  const Membership = entityFromTable("Membership", source, ["tenant", "user"])
    .defaultSelection(["tenant", "user"])
    .build();
  const runner = createQueryRunner(
    { Membership },
    { client: { rawQuery: vi.fn(), rawCommand: vi.fn() } },
  );
  // biome-ignore lint/correctness/noConstantCondition: compile-time negative assertions only.
  if (false) {
    void runner("Membership").findById({ tenant: 1, user: "2" });
    // @ts-expect-error Every composite key is required.
    void runner("Membership").findById({ tenant: 1 });
    // @ts-expect-error The bigint part remains a string.
    void runner("Membership").findById({ tenant: 1, user: 2 });
  }
  expect(() =>
    entityFromTable("Invalid", table("logs", { message: column.text() }), [
      "message",
    ]),
  ).toThrow("primary key");
  expect(() =>
    entityFromTable("Duplicate", source, ["tenant", "tenant"]),
  ).toThrow("already exists");
});

test.each(["tinyint", "smallint"] as const)(
  "%s stays a number and GraphQL Int, including key lookup",
  async (kind) => {
    const source = table(
      "counters",
      { id: column[kind](), value: column[kind]().nullable() },
      { primaryKey: ["id"] },
    );
    const Counter = entityFromTable("Counter", source, ["id", "value"])
      .defaultSelection(["id", "value"])
      .build();
    expect(Counter.fields.id.type.name).toBe("Int");
    expect(Counter.fields.value.type).toEqual({
      name: "Int",
      nullable: true,
      array: false,
    });
    const rawQuery = vi.fn().mockResolvedValue([[1, null]]);
    const runner = createQueryRunner(
      { Counter },
      { client: { rawQuery, rawCommand: vi.fn() } },
    );
    const result: { id: number; value: number | null } | null =
      await runner("Counter").findById(1);
    expect(result).toEqual({ id: 1, value: null });
    rawQuery.mockResolvedValue([[1, 32768]]);
    await expect(runner("Counter").findById(1)).rejects.toThrow(kind);
    // biome-ignore lint/correctness/noConstantCondition: negative type assertion only.
    if (false) {
      // @ts-expect-error Small integer primary keys are numbers.
      await runner("Counter").findById("1");
    }
  },
);
