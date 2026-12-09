import {
  createSqlGenerator,
  DBClient,
  QExpr as qe,
  SQLTransaction,
} from "@kataori/db";
import { vi } from "vitest";
import { createQueryRunner, EntityBuilder, gql } from "../index.js";
import { planNestedWrite } from "./nestedWrites.js";

const byId = ({
  field,
}: {
  field: (column: string) => ReturnType<typeof qe.field>;
}) => qe.eq(field("id"), qe.value(1));
function definitions() {
  const User = new EntityBuilder("User", "users", "id")
    .write({
      create: (data: { name: string }) => data,
      update: (data: { name?: string }) => data,
    })
    .addColumn("id", gql.type("Int"), Number)
    .addEntityField("posts", "Post", {
      array: true,
      condition: (a, b) => qe.eq(qe.field(a, "id"), qe.field(b, "author_id")),
      write: { owner: "child", columns: { id: "author_id" } },
    })
    .build();
  const Post = new EntityBuilder("Post", "posts", "id")
    .write({
      create: (data: { title: string }) => data,
      update: (data: { title?: string }) => data,
    })
    .addColumn("id", gql.type("Int"), Number)
    .addEntityField("author", User, {
      condition: (a, b) => qe.eq(qe.field(a, "author_id"), qe.field(b, "id")),
      write: { owner: "parent", columns: { author_id: "id" } },
    })
    .addEntityField("readOnly", User, {
      condition: (a, b) => qe.eq(qe.field(a, "author_id"), qe.field(b, "id")),
    })
    .build();
  return { User, Post };
}

test.each([
  null,
  [],
  { missing: { connect: { where: byId } } },
  { readOnly: { connect: { where: byId } } },
  { author: [] },
  { author: {} },
  { author: { delete: {} } },
  { author: { create: { data: { name: "A" } }, connect: { where: byId } } },
  { author: { connect: {} } },
  { author: { connect: { where: byId, scopes: false } } },
  { author: { create: {} } },
  { author: { update: { data: { name: "A" } } } },
])("invalid nested create %p fails before client access", async (relations) => {
  const client = vi.fn();
  const runner = createQueryRunner(definitions(), { client });
  await expect(
    runner("Post").create({
      data: { title: "A" },
      relations: relations as never,
    }),
  ).rejects.toThrow();
  expect(client).not.toHaveBeenCalled();
});

test("to-many update requires where and neither cardinality nor unknown children can be bypassed at runtime", () => {
  const entities = definitions();
  expect(() =>
    planNestedWrite(
      entities,
      {
        entity: "User",
        data: {},
        where: byId,
        relations: { posts: [{ update: { data: { title: "X" } } }] },
      },
      "update",
    ),
  ).toThrow("nested update where");
  expect(() =>
    planNestedWrite(
      entities,
      {
        entity: "User",
        data: {},
        where: byId,
        relations: { posts: { connect: { where: byId } } },
      },
      "update",
    ),
  ).toThrow("requires an array");
  delete (entities as Partial<typeof entities>).Post;
  expect(() =>
    planNestedWrite(
      entities,
      {
        entity: "User",
        data: { name: "A" },
        relations: { posts: [{ create: { data: { title: "X" } } }] },
      },
      "create",
    ),
  ).toThrow("Unknown entity");
});

test("unconfigured child operation and incomplete composite key mappings fail in planning", () => {
  const entities = definitions();
  entities.User.writes = undefined;
  expect(() =>
    planNestedWrite(
      entities,
      {
        entity: "Post",
        data: { title: "A" },
        relations: { author: { create: { data: { name: "A" } } } },
      },
      "create",
    ),
  ).toThrow("does not define create");
  entities.User.idColumns = ["tenant", "id"];
  expect(() =>
    planNestedWrite(
      entities,
      {
        entity: "Post",
        data: { title: "A" },
        relations: { author: { connect: { where: byId } } },
      },
      "create",
    ),
  ).toThrow("all primary key");
});

test("cyclic input and excessive depth are rejected, while shared finite input is allowed", () => {
  const entities = definitions();
  const relations: Record<string, unknown> = {};
  relations.author = {
    create: {
      data: { name: "A" },
      relations: { posts: [{ create: { data: { title: "A" }, relations } }] },
    },
  };
  expect(() =>
    planNestedWrite(
      entities,
      { entity: "Post", data: { title: "A" }, relations },
      "create",
    ),
  ).toThrow("Cyclic");
  let tree: unknown;
  for (let i = 0; i < 35; i++)
    tree = {
      author: {
        create: {
          data: { name: "A" },
          relations: {
            posts: [{ create: { data: { title: "A" }, relations: tree } }],
          },
        },
      },
    };
  expect(() =>
    planNestedWrite(
      entities,
      { entity: "Post", data: { title: "A" }, relations: tree },
      "create",
    ),
  ).toThrow("32 levels");
  const shared = { create: { data: { title: "A" } } };
  expect(
    planNestedWrite(
      entities,
      {
        entity: "User",
        data: { name: "A" },
        relations: { posts: [shared, shared] },
      },
      "create",
    ).relations[0].actions,
  ).toHaveLength(2);
});

test("nested writes refuse nontransactional clients rather than partially write", async () => {
  const rawCommand = vi.fn(),
    rawQuery = vi.fn();
  const runner = createQueryRunner(definitions(), {
    client: { rawCommand, rawQuery },
  });
  await expect(
    runner("Post").create({
      data: { title: "A" },
      relations: { author: { create: { data: { name: "A" } } } },
    }),
  ).rejects.toThrow("managed transaction");
  expect(rawCommand).not.toHaveBeenCalled();
  expect(rawQuery).not.toHaveBeenCalled();
});

test("relation mappings are copied and invalid ownership/mapping is rejected", () => {
  const columns = { author_id: "id" };
  const builder = new EntityBuilder("Post", "posts", "id")
    .addColumn("id", gql.type("Int"), Number)
    .addEntityField("author", "User", {
      condition: (a, b) => qe.eq(qe.field(a, "author_id"), qe.field(b, "id")),
      write: { owner: "parent", columns },
    });
  columns.author_id = "changed";
  const first = builder.build();
  first.relations.author.write!.columns.author_id = "changed again";
  expect(builder.build().relations.author.write?.columns.author_id).toBe("id");
  expect(() =>
    builder.addEntityField("invalid", "User", {
      array: true,
      condition: () => qe.raw("1=1"),
      write: { owner: "parent", columns: { author_id: "id" } },
    }),
  ).toThrow("single relation");
  expect(() =>
    builder.addEntityField("invalid", "User", {
      condition: () => qe.raw("1=1"),
      write: { owner: "child", columns: { "a.b": "id" } },
    }),
  ).toThrow("unqualified");
});

class WriteTransaction extends SQLTransaction {
  commit = vi.fn(async () => {});
  rollback = vi.fn(async () => {});
  discard = vi.fn(async () => {});
  rawQuery = vi.fn();
  rawCommand = vi
    .fn()
    .mockResolvedValue({ insertId: 1, affectedRows: 1, changedRows: 0 });
  protected execSql(): never {
    throw new Error("Unexpected SQL dispatch");
  }
}
class WriteClient extends DBClient {
  readonly session: WriteTransaction;
  constructor(dialect: "mysql" | "postgres") {
    super(undefined, createSqlGenerator(dialect));
    this.session = new WriteTransaction(this.sql);
  }
  transaction = vi.fn(async () => this.session);
  release = vi.fn(async () => {});
  protected execSql(): never {
    throw new Error("Nested write escaped its transaction");
  }
}
function execution(dialect: "mysql" | "postgres" = "mysql") {
  const client = new WriteClient(dialect);
  const entities = definitions();
  const runner = createQueryRunner(entities, { client });
  return { entities, client, session: client.session, runner };
}

test.each([0, 0n])(
  "missing MySQL generated ID (%p) rolls back before inserting children",
  async (insertId) => {
    const { session, runner } = execution();
    session.rawCommand.mockResolvedValue({
      insertId,
      affectedRows: 1,
      changedRows: 0,
    });
    await expect(
      runner("User").create({
        data: { name: "A" },
        relations: { posts: [{ create: { data: { title: "P" } } }] },
      }),
    ).rejects.toThrow("Missing relation key: id");
    expect(session.rawCommand).toHaveBeenCalledTimes(1);
    expect(session.rawQuery).not.toHaveBeenCalled();
    expect(session.rollback).toHaveBeenCalledTimes(1);
    expect(session.commit).not.toHaveBeenCalled();
  },
);

test.each([{ rows: [] }, { rows: [{ id: 1 }, { id: 2 }] }])(
  "invalid PostgreSQL RETURNING result %p rolls back before children",
  async ({ rows }) => {
    const { session, runner } = execution("postgres");
    session.rawQuery.mockResolvedValueOnce(rows);
    await expect(
      runner("User").create({
        data: { name: "A" },
        relations: { posts: [{ create: { data: { title: "P" } } }] },
      }),
    ).rejects.toThrow("must insert one row");
    expect(session.rawQuery).toHaveBeenCalledTimes(1);
    expect(session.rawQuery.mock.calls[0][0]).toContain("RETURNING *");
    expect(session.rawCommand).not.toHaveBeenCalled();
    expect(session.rollback).toHaveBeenCalledTimes(1);
    expect(session.commit).not.toHaveBeenCalled();
  },
);

test.each([{ rows: [] }, { rows: [{ id: 1 }, { id: 2 }] }])(
  "connect must identify exactly one visible parent: %p",
  async ({ rows }) => {
    const { session, runner } = execution();
    session.rawQuery.mockResolvedValueOnce(rows);
    await expect(
      runner("Post").create({
        data: { title: "P" },
        relations: { author: { connect: { where: byId } } },
      }),
    ).rejects.toThrow(rows.length ? "exactly one User" : "not found");
    expect(session.rawQuery.mock.calls[0][0]).toContain(
      "ORDER BY `t0`.`id` ASC LIMIT 2 FOR UPDATE",
    );
    expect(session.rawCommand).not.toHaveBeenCalled();
    expect(session.rollback).toHaveBeenCalledTimes(1);
    expect(session.commit).not.toHaveBeenCalled();
  },
);

test("conflicting child foreign keys roll back the parent insert without inserting the child", async () => {
  const { session, runner, entities } = execution();
  entities.Post.writes!.create = () => ({ title: "P", author_id: 2 });
  session.rawQuery.mockResolvedValueOnce([{ id: 1, name: "A" }]);
  await expect(
    runner("User").create({
      data: { name: "A" },
      relations: { posts: [{ create: { data: { title: "P" } } }] },
    }),
  ).rejects.toThrow("Conflicting relation key: author_id");
  expect(session.rawCommand).toHaveBeenCalledTimes(1);
  expect(session.rollback).toHaveBeenCalledTimes(1);
  expect(session.commit).not.toHaveBeenCalled();
});

test("a row hidden by its scope after insert rolls back without writing children", async () => {
  const { session, runner, entities } = execution();
  entities.User.scopes = [
    {
      name: "tenant",
      condition: ({ field }) => qe.eq(field("tenant_id"), qe.value(7)),
    },
  ];
  session.rawQuery.mockResolvedValueOnce([]);
  await expect(
    runner("User").create({
      data: { name: "A" },
      relations: { posts: [{ create: { data: { title: "P" } } }] },
    }),
  ).rejects.toThrow("not found");
  expect(session.rawQuery.mock.calls[0][0]).toContain("tenant_id");
  expect(session.rawCommand).toHaveBeenCalledTimes(1);
  expect(session.rollback).toHaveBeenCalledTimes(1);
  expect(session.commit).not.toHaveBeenCalled();
});

test("large generated IDs preserve exact values when propagating a child foreign key", async () => {
  const { session, runner, entities } = execution();
  const id = "9007199254740993";
  entities.Post.writes!.create = () => ({ title: "P", author_id: id });
  session.rawCommand
    .mockResolvedValueOnce({
      insertId: BigInt(id),
      affectedRows: 1,
      changedRows: 0,
    })
    .mockResolvedValueOnce({ insertId: 2, affectedRows: 1, changedRows: 0 });
  session.rawQuery
    .mockResolvedValueOnce([{ id, name: "A" }])
    .mockResolvedValue([{ id: 2, title: "P", author_id: id }]);
  await runner("User").create({
    data: { name: "A" },
    relations: { posts: [{ create: { data: { title: "P" } } }] },
  });
  expect(session.rawCommand.mock.calls[1][0]).toContain(id);
  expect(session.rawQuery.mock.calls[0][0]).toContain(id);
  expect(session.commit).toHaveBeenCalledTimes(1);
  expect(session.rollback).not.toHaveBeenCalled();
});

test.each(["create", "connect"] as const)(
  "nested %s checks the assigned foreign key and rolls back the parent",
  async (action) => {
    const { session, runner, entities } = execution();
    const check = vi.fn(() => false);
    entities.Post.writeChecks = [check];
    session.rawQuery
      .mockResolvedValueOnce([{ id: 1, name: "A" }])
      .mockResolvedValueOnce([{ id: 2, title: "P" }]);
    const child =
      action === "create"
        ? { create: { data: { title: "P" } } }
        : { connect: { where: byId } };
    await expect(
      runner("User").create({
        data: { name: "A" },
        relations: { posts: [child] },
      }),
    ).rejects.toMatchObject({ extensions: { code: "BAD_USER_INPUT" } });
    expect(check).toHaveBeenCalledWith(
      action === "create" ? { title: "P", author_id: 1 } : { author_id: 1 },
      expect.objectContaining({
        operation: action === "create" ? "create" : "update",
      }),
    );
    expect(session.rawCommand).toHaveBeenCalledTimes(1);
    expect(session.rollback).toHaveBeenCalledTimes(1);
  },
);

test("connect checks can read both the locked child's existing value and the newly assigned FK", async () => {
  const { session, runner, entities } = execution();
  const seen: unknown[] = [];
  entities.Post.writeChecks = [
    async (_values, { getValues }) => {
      const { title, author_id } = await getValues("title", "author_id");
      seen.push(title, author_id);
      return false;
    },
  ];
  session.rawQuery
    .mockResolvedValueOnce([{ id: 1, name: "A" }])
    .mockResolvedValueOnce([{ id: 2, title: "P", author_id: 99 }]);
  await expect(
    runner("User").create({
      data: { name: "A" },
      relations: { posts: [{ connect: { where: byId } }] },
    }),
  ).rejects.toMatchObject({ extensions: { code: "BAD_USER_INPUT" } });
  expect(seen).toEqual(["P", 1]);
  expect(session.rawQuery).toHaveBeenCalledTimes(2);
  expect(session.rollback).toHaveBeenCalledTimes(1);
});
