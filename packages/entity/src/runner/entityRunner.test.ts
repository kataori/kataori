import { vi } from "vitest";
import { createQueryRunner, EntityBuilder, gql } from "../index.js";

const User = new EntityBuilder("User", "users", "id")
  .write({ create: (data: { name: string }) => ({ name: data.name }) })
  .addColumn("id", gql.type("Int"), Number)
  .build();

test("binding validates own entity names without acquiring a client or parsing context", () => {
  const client = vi.fn();
  const context = vi.fn();
  const runner = createQueryRunner({ User }, { client, context });
  expect(typeof runner).toBe("function");
  expect(runner).not.toHaveProperty("fetch");
  expect(runner).not.toHaveProperty("create");
  expect(() => runner("Missing" as never)).toThrow("Unknown entity: Missing");
  expect(() => runner("toString" as never)).toThrow("Unknown entity: toString");
  expect(runner("User").select(["id"])).toEqual(["id"]);
  expect(client).not.toHaveBeenCalled();
  expect(context).not.toHaveBeenCalled();
});

test("entity client overrides are immutable and client factories run per operation", async () => {
  const base = {
    rawQuery: vi.fn().mockResolvedValue([[1]]),
    rawCommand: vi.fn(),
  };
  const override = {
    rawQuery: vi.fn().mockResolvedValue([[2]]),
    rawCommand: vi.fn(),
  };
  const factory = vi.fn(async () => override);
  const runner = createQueryRunner({ User }, { client: base });
  const users = runner("User");
  const scoped = users.withClient(factory);
  expect(factory).not.toHaveBeenCalled();
  expect(await scoped.count()).toBe(2);
  expect(await scoped.exists()).toBe(true);
  expect(await users.count()).toBe(1);
  expect(await runner("User").count()).toBe(1);
  expect(factory).toHaveBeenCalledTimes(2);
});

test("untyped argument objects cannot override the entity bound to a handle", async () => {
  const rawQuery = vi.fn().mockResolvedValue([[1]]);
  const rawCommand = vi
    .fn()
    .mockResolvedValue({ affectedRows: 1, changedRows: 0, insertId: 1 });
  const Other = new EntityBuilder("Other", "other", "id")
    .addColumn("id", gql.type("Int"), Number)
    .build();
  const users = createQueryRunner(
    { User, Other },
    { client: { rawQuery, rawCommand } },
  )("User");
  await users.fetch({ target: ["id"], entity: "Other" } as never);
  await users.create({ data: { name: "Alice" }, entity: "Other" } as never);
  expect(rawQuery.mock.calls[0][0]).toContain("`users`");
  expect(rawCommand.mock.calls[0][0]).toContain("`users`");
});
