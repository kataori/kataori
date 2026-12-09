import { vi } from "vitest";
import { createQueryRunner, EntityBuilder, gql } from "../index.js";

const Decimal = gql.defineType(
  { name: "ExactDecimal", type: "scalar" },
  (v): v is string => typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v),
);

test("columns decode renamed DB values, preserve decimal precision and support nullable values", async () => {
  const User = new EntityBuilder("User", "users", "user_id")
    .addColumn("id", gql.type("Int"), Number, "user_id")
    .addColumn(
      "name",
      gql.type("String", false, true),
      (v) => (v === null ? null : String(v)),
      "display_name",
    )
    .addColumn("balance", gql.type(Decimal), String)
    .build();
  const balance = "9007199254740993.000000000000000001";
  const rawQuery = vi.fn().mockResolvedValue([[1, null, balance]]);
  const result = await createQueryRunner(
    { User },
    { client: { rawQuery, rawCommand: vi.fn() } },
  )("User").fetch({ target: ["id", "name", "balance"] });
  expect(result).toEqual([{ id: 1, name: null, balance }]);
  expect(rawQuery.mock.calls[0][0]).toContain("`t0`.`display_name`");
});

test.each([NaN, Infinity, 1.5, 2147483648])(
  "columns reject invalid Int results %s",
  async (value) => {
    const Item = new EntityBuilder("Item", "items", "id")
      .addColumn("id", gql.type("Int"), Number)
      .build();
    const runner = createQueryRunner(
      { Item },
      {
        client: {
          rawQuery: vi.fn().mockResolvedValue([[value]]),
          rawCommand: vi.fn(),
        },
      },
    );
    await expect(runner("Item").fetch({ target: ["id"] })).rejects.toThrow(
      "Item.id",
    );
  },
);

test("columns validate custom values and list elements, propagate parser errors, and reject collisions", async () => {
  const parse = vi.fn((v: unknown) => String(v).split(","));
  const builder = new EntityBuilder("Item", "items", "id").addColumn(
    "tags",
    gql.type("String", true),
    parse,
  );
  expect(() => builder.addColumn("tags", gql.type("Int"), Number)).toThrow(
    "already exists",
  );
  const Item = builder.addColumn("balance", gql.type(Decimal), String).build();
  const rawQuery = vi.fn().mockResolvedValue([["a,b", "invalid", 1]]);
  const runner = createQueryRunner(
    { Item },
    { client: { rawQuery, rawCommand: vi.fn() } },
  );
  await expect(
    runner("Item").fetch({ target: ["tags", "balance"] }),
  ).rejects.toThrow("Item.balance");
  rawQuery.mockResolvedValue([["a,b", "1.0001", 1]]);
  await expect(
    runner("Item").fetch({ target: ["tags", "balance"] }),
  ).resolves.toEqual([{ tags: ["a", "b"], balance: "1.0001" }]);
  parse.mockReturnValueOnce([null] as never);
  await expect(
    runner("Item").fetch({ target: ["tags", "balance"] }),
  ).rejects.toThrow("Item.tags");
  const error = new Error("parser failed");
  parse.mockImplementationOnce(() => {
    throw error;
  });
  await expect(
    runner("Item").fetch({ target: ["tags", "balance"] }),
  ).rejects.toBe(error);
});
