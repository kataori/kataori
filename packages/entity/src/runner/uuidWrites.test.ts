import { column, table, uuid } from "@kataori/db/schema";
import { vi } from "vitest";
import { createQueryRunner, entityFromTable } from "../index.js";
import { mapWriteValues } from "./nestedWrites.js";

test.each(["uuidv4", "uuidv7"] as const)(
  "%s creates a fresh default per row, accepts explicit IDs and never regenerates on update",
  async (kind) => {
    const users = table(
      "users",
      { id: column[kind](), name: column.varchar(50) },
      { primaryKey: ["id"] },
    );
    const User = entityFromTable("User", users, ["id", "name"])
      .write({
        create: (data: { id?: string; name: string }) => data,
        update: (data: { id?: string; name: string }) => data,
      })
      .build();
    const rawCommand = vi
      .fn()
      .mockResolvedValue({ insertId: 0, affectedRows: 1, changedRows: 1 });
    const runner = createQueryRunner(
      { User },
      { client: { rawQuery: vi.fn(), rawCommand } },
    );
    const input = { name: "Alice" };
    await runner("User").create({ data: input });
    await runner("User").create({ data: input });
    const first = rawCommand.mock.calls[0][0].match(/[0-9a-f]{32}/)?.[0];
    const second = rawCommand.mock.calls[1][0].match(/[0-9a-f]{32}/)?.[0];
    expect(first?.[12]).toBe(kind === "uuidv4" ? "4" : "7");
    expect(second).not.toBe(first);
    expect(input).toEqual({ name: "Alice" });
    const id = uuid.v4();
    await runner("User").create({
      data: { id: id.toUpperCase(), name: "Bob" },
    });
    expect(rawCommand.mock.calls[2][0]).toContain(id.replaceAll("-", ""));
    await runner("User").update({
      data: { id: id.toUpperCase(), name: "Changed" },
    });
    expect(rawCommand.mock.calls[3][0].split(" WHERE ")[0]).not.toMatch(
      /`id`\s*=/,
    );
    expect(rawCommand.mock.calls[3][0]).toContain(id.replaceAll("-", ""));
    const calls = rawCommand.mock.calls.length;
    await expect(
      runner("User").create({ data: { id: "bad", name: "Bad" } }),
    ).rejects.toThrow("UUID");
    expect(rawCommand).toHaveBeenCalledTimes(calls);
  },
);

test("unselected generated columns still apply and managed settings cannot silently conflict", async () => {
  const users = table(
    "users",
    { id: column.uuidv7(), name: column.text() },
    { primaryKey: ["id"] },
  );
  const builder = entityFromTable("User", users, ["name"]).write({
    create: (data: { name: string }) => data,
  });
  const User = builder.build();
  const values = await mapWriteValues(User, "create", { name: "A" }, {}, "t0");
  expect(values.id).toMatch(/-7/);
  expect(Object.keys(User.fields)).toEqual(["name"]);
  expect(() => builder.timestamps({ createdAt: "id" })).toThrow(
    "Duplicate managed",
  );
  expect(() => builder.generatedColumn("id", uuid.v4, String)).toThrow(
    "Duplicate managed",
  );
});
