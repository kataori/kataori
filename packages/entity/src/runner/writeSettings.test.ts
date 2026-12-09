import { QExpr as qe } from "@kataori/db";
import { vi } from "vitest";
import {
  createKataori,
  createQueryRunner,
  EntityBuilder,
  gql,
} from "../index.js";
import type { EntityWriteValues } from "../writes.js";
import { mapWriteValues, planNestedWrite } from "./nestedWrites.js";

const parse = (raw: unknown) => {
  if (
    !raw ||
    typeof raw !== "object" ||
    !("tenant" in raw) ||
    typeof raw.tenant !== "string"
  )
    throw new Error("tenant required");
  return { tenant: raw.tenant };
};
const instant = new Date("2026-12-03T12:34:56.000Z");
const where = ({
  field,
}: {
  field: (column: string) => ReturnType<typeof qe.field>;
}) => qe.eq(field("id"), qe.value(1));
const builder = () =>
  new EntityBuilder("User", "users", "id")
    .addColumn("id", gql.type("Int"), Number)
    .write({
      create: (data: { name: string }) => data,
      update: (data: { name?: string }) => data,
    });
const configured = () =>
  builder()
    .contextColumn("tenant", "tenant_id", parse, (ctx) => ctx.tenant)
    .timestamps({ now: () => instant });

function setup(
  User = configured().build(),
  dialect: "mysql" | "postgres" = "mysql",
) {
  const rawCommand = vi
    .fn()
    .mockResolvedValue({ affectedRows: 1, changedRows: 1, insertId: 1 });
  const rawQuery = vi.fn().mockResolvedValue([[1]]);
  const client = { dialect, rawCommand, rawQuery };
  return {
    client,
    rawCommand,
    rawQuery,
    runner: createQueryRunner({ User }, { client }),
  };
}

test.each(["mysql", "postgres"] as const)(
  "%s automatically writes context and timestamps, scopes reads/updates, preserves createdAt",
  async (dialect) => {
    const { runner, rawCommand, rawQuery } = setup(undefined, dialect);
    const ctx = { tenant: "9007199254740993.123456789012345678" };
    await runner("User").create({ ctx, data: { name: "Alice" } });
    const inserted = rawCommand.mock.calls[0][0];
    expect(inserted).toContain(ctx.tenant);
    expect(inserted).toContain("tenant_id");
    expect(inserted).toContain("created_at");
    expect(inserted).toContain("updated_at");
    expect(inserted.match(/2026-12-03/g)).toHaveLength(2);
    await runner("User").updateWhere({ ctx, data: { name: "Bob" }, where });
    const updated = rawCommand.mock.calls[1][0].replace(/[`"\n\t]/g, "");
    expect(updated).toContain("updated_at =");
    expect(updated).not.toContain("created_at");
    expect(updated.split(" WHERE ")[0]).not.toContain("tenant_id");
    expect(updated).toMatch(/t0\.tenant_id\s+=/);
    await runner("User").count({ ctx });
    expect(rawQuery.mock.calls[0][0]).toContain(ctx.tenant);
    await runner("User").updateWhere({ ctx, data: {}, where, scopes: false });
    expect(rawCommand.mock.calls[2][0]).toContain("updated_at");
    expect(rawCommand.mock.calls[2][0]).not.toContain("tenant_id");
  },
);

test.each(["create", "update"] as const)(
  "%s rejects manual timestamp/context assignment before opening a client",
  async (operation) => {
    const attempts: EntityWriteValues[] = [
      { created_at: instant },
      { updated_at: instant },
      { tenant_id: "other" },
    ];
    for (const values of attempts) {
      const User = configured()
        .write({
          create: (_data: undefined) => values,
          update: (_data: undefined) => values,
        })
        .build();
      const client = vi.fn();
      const user = createQueryRunner({ User }, { client })("User");
      await expect(
        user[operation === "update" ? "updateWhere" : operation]({
          ctx: { tenant: "self" },
          data: undefined,
          where,
        }),
      ).rejects.toThrow(/context column|Timestamp column/);
      expect(client).not.toHaveBeenCalled();
    }
  },
);

test("context values are validated for both writes and reads", async () => {
  for (const value of [
    null,
    undefined,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    new Date(),
    {},
    Promise.resolve(1),
  ]) {
    const User = builder()
      .contextColumn(
        "tenant",
        "tenant_id",
        () => value as never,
        (value) => value,
      )
      .build();
    const { runner, rawCommand, rawQuery } = setup(User);
    await expect(
      runner("User").create({ data: { name: "A" } }),
    ).rejects.toThrow("contextColumn requires");
    await expect(runner("User").count()).rejects.toThrow(
      "contextColumn requires",
    );
    expect(rawCommand).not.toHaveBeenCalled();
    expect(rawQuery).not.toHaveBeenCalled();
  }
});

test("missing context rejects creates; scalar update cannot reassign context even with scopes disabled", async () => {
  const { runner, rawCommand } = setup();
  await expect(runner("User").create({ data: { name: "A" } })).rejects.toThrow(
    "tenant required",
  );
  const User = configured()
    .write({ update: (_: undefined) => ({ tenant_id: "1" }) })
    .build();
  const updater = createQueryRunner(
    { User },
    { client: { rawCommand, rawQuery: vi.fn() } },
  );
  await expect(
    updater("User").updateWhere({ data: undefined, where, scopes: false }),
  ).rejects.toThrow("Cannot update context column");
  expect(rawCommand).not.toHaveBeenCalled();
});

test("timestamps uses one clock reading, snapshots Date, accepts renamed/disabled columns", async () => {
  const date = new Date(instant);
  const now = vi.fn(() => date);
  const User = builder()
    .timestamps({ createdAt: "created", updatedAt: "modified", now })
    .build();
  const values = await mapWriteValues(
    User,
    "create",
    { name: "A" },
    undefined,
    "t0",
  );
  date.setFullYear(2000);
  expect(values).toEqual({ name: "A", created: instant, modified: instant });
  expect(values.created).not.toBe(values.modified);
  expect(now).toHaveBeenCalledTimes(1);
  const createdOnly = builder().timestamps({ updatedAt: false, now }).build();
  expect(
    await mapWriteValues(createdOnly, "update", { name: "B" }, undefined, "t0"),
  ).toEqual({ name: "B" });
  expect(now).toHaveBeenCalledTimes(1);
  const updatedOnly = builder()
    .timestamps({ createdAt: false, now: () => instant })
    .build();
  expect(
    await mapWriteValues(updatedOnly, "create", { name: "A" }, undefined, "t0"),
  ).toEqual({ name: "A", updated_at: instant });
});

test.each([null, new Date(NaN), "2026-01-01", Promise.resolve(instant)])(
  "invalid clock output %p fails before client access",
  async (invalid) => {
    const User = builder()
      .timestamps({ now: () => invalid as never })
      .build();
    const client = vi.fn();
    await expect(
      createQueryRunner(
        { User },
        { client },
      )("User").create({ data: { name: "A" } }),
    ).rejects.toThrow("valid Date");
    expect(client).not.toHaveBeenCalled();
  },
);

test("configuration rejects duplicate columns/scopes, invalid identifiers and clocks", () => {
  for (const column of ["", " ", "u.tenant"])
    expect(() =>
      builder().contextColumn("tenant", column, parse, (c) => c.tenant),
    ).toThrow("column");
  expect(() =>
    configured().contextColumn("tenant2", "tenant_id", parse, (c) => c.tenant),
  ).toThrow("Duplicate managed");
  expect(() =>
    configured().contextColumn("tenant", "other", parse, (c) => c.tenant),
  ).toThrow("Duplicate scope");
  expect(() =>
    configured().contextColumn("time", "created_at", parse, (c) => c.tenant),
  ).toThrow("Duplicate managed");
  expect(() =>
    builder()
      .contextColumn("time", "created_at", parse, (c) => c.tenant)
      .timestamps(),
  ).toThrow("Duplicate managed");
  expect(() => configured().timestamps()).toThrow("already configured");
  expect(() =>
    builder().timestamps({ createdAt: false, updatedAt: false }),
  ).toThrow("at least one");
  expect(() =>
    builder().timestamps({ createdAt: "same", updatedAt: "same" }),
  ).toThrow("different");
  expect(() => builder().timestamps({ now: 1 as never })).toThrow("function");
});

test("build snapshots settings and subsequent write definitions still receive settings", async () => {
  const options = {
    createdAt: "created",
    updatedAt: "updated",
    now: () => instant,
  };
  const b = builder().timestamps(options);
  const before = b.build();
  options.createdAt = "wrong";
  b.contextColumn("tenant", "tenant_id", parse, (c) => c.tenant);
  const after = b.write({ create: (_: undefined) => ({}) }).build();
  expect(before.contextColumns).toBeUndefined();
  before.timestamps!.createdAt = "changed";
  expect(
    await mapWriteValues(after, "create", undefined, { tenant: "7" }, "t0"),
  ).toEqual({ tenant_id: "7", created: instant, updated: instant });
});

test("bigint context stays exact and does not coerce decimal input through Number", async () => {
  const User = builder()
    .contextColumn(
      "tenant",
      "tenant",
      () => 9007199254740993n,
      (x) => x,
    )
    .write({ create: (data: { tenant?: string }) => data })
    .build();
  expect(
    await mapWriteValues(
      User,
      "create",
      { tenant: "9007199254740993" },
      undefined,
      "t0",
    ),
  ).toEqual({ tenant: "9007199254740993" });
  await expect(
    mapWriteValues(
      User,
      "create",
      { tenant: "9007199254740993.000000000000000001" },
      undefined,
      "t0",
    ),
  ).rejects.toThrow("Conflicting context");
});

test("ALS resolves context at execution time, including explicit client overrides", async () => {
  const { client, rawCommand } = setup();
  const app = createKataori({
    entities: { User: configured().build() },
    client,
    context: parse,
  });
  const users = app.runner("User").withClient(client);
  await app.run({ tenant: "first" }, () =>
    users.create({ data: { name: "A" } }),
  );
  await app.run({ tenant: "second" }, () =>
    users.create({ data: { name: "B" } }),
  );
  expect(rawCommand.mock.calls[0][0]).toContain("first");
  expect(rawCommand.mock.calls[1][0]).toContain("second");
});

test("relation mappings cannot overwrite managed timestamps", () => {
  const User = configured()
    .addEntityField("parent", "Parent", {
      condition: (u, p) => qe.eq(qe.field(u, "updated_at"), qe.field(p, "id")),
      write: { owner: "parent", columns: { updated_at: "id" } },
    })
    .build();
  const Parent = new EntityBuilder("Parent", "parents", "id")
    .addColumn("id", gql.type("Int"), Number)
    .build();
  expect(() =>
    planNestedWrite(
      { User, Parent },
      {
        entity: "User",
        data: { name: "A" },
        relations: { parent: { connect: { where } } },
      },
      "create",
    ),
  ).toThrow("managed timestamp");
});
