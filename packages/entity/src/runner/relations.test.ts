import { QExpr as qe } from "@kataori/db";
import { vi } from "vitest";
import { EntityBuilder } from "../builder/EntityBuilder.js";
import { fieldInput } from "../builder/fieldInput.js";
import { GQLBuilder } from "../builder/GQLBuilder.js";
import { gql } from "../builder/gql.js";
import { createQueryRunner } from "./QueryRunner.js";

const getDbClient = vi.fn();

function rows(records: Record<string, unknown>[]) {
  const rawQuery = vi.fn(async (sql: string) => {
    const columns = sql
      .slice(7, sql.indexOf(" FROM "))
      .split(", ")
      .map((column) => column.replaceAll("`", ""));
    return records.map((record) =>
      columns.map((column) => {
        if (!Object.hasOwn(record, column))
          throw new Error(`Missing fixture column ${column}`);
        return record[column];
      }),
    );
  });
  vi.mocked(getDbClient).mockReturnValue({ rawQuery } as never);
  vi.spyOn(console, "log").mockImplementation(() => {});
  return rawQuery;
}
const author = { name: "author", fields: () => ["fullName"] as const } as const;
function entities() {
  const fullName = vi.fn(([first, last]: unknown[]) => `${first} ${last}`);
  const User = new EntityBuilder("User", "users", "id")
    .addField("first", gql.type("String"))
    .addField("fullName", gql.type("String"), ["first", "last"], fullName)
    .build();
  const post = new EntityBuilder("Post", "posts", "id")
    .addField("title", gql.type("String"))
    .addRelation("author", {
      childEntity: "User",
      array: false,
      condition: (p, u) => qe.eq(qe.field(p, "author_id"), qe.field(u, "id")),
    });
  return { User, post, fullName };
}

test("resolves related multi-column fields before the parent and hides unselected identities", async () => {
  const { User, post, fullName } = entities();
  const label = vi.fn(([value]: unknown[]) =>
    value === null ? null : (value as unknown[])[0],
  );
  const Post = post
    .addField("authorName", gql.type("String", false, true), [author], label)
    .build();
  rows([
    { "t0.id": 1, "t1.id": 10, "t1.first": "Alice", "t1.last": "Smith" },
    { "t0.id": 2, "t1.id": 11, "t1.first": "Bob", "t1.last": "Jones" },
  ]);
  await expect(
    createQueryRunner(
      { Post, User },
      { client: getDbClient },
    )("Post").fetch({
      target: ["authorName"],
    }),
  ).resolves.toEqual([
    { authorName: "Alice Smith" },
    { authorName: "Bob Jones" },
  ]);
  expect(fullName).toHaveBeenCalledTimes(2);
  expect(label).toHaveBeenNthCalledWith(1, [["Alice Smith"]]);
});

test("keeps missing single relations null without evaluating child resolvers", async () => {
  const { User, post, fullName } = entities();
  const value = vi.fn(([item]: unknown[]) => item);
  const Post = post
    .addField("authorValues", gql.type("String"), [author], value)
    .build();
  rows([{ "t0.id": 0, "t1.id": null, "t1.first": null, "t1.last": null }]);
  await expect(
    createQueryRunner(
      { Post, User },
      { client: getDbClient },
    )("Post").fetch({
      target: ["authorValues", author],
    }),
  ).resolves.toEqual([{ authorValues: null, author: null }]);
  expect(value).toHaveBeenCalledWith([null]);
  expect(fullName).not.toHaveBeenCalled();
});

function collectionEntities() {
  const amount = vi.fn(([value]: unknown[]) => Number(value) * 2);
  const Item = new EntityBuilder("Item", "items", "id")
    .addField("amount", gql.type("Int"), "amount", amount)
    .build();
  const Tag = new EntityBuilder("Tag", "tags", "id")
    .addField("name", gql.type("String"))
    .build();
  const sum = vi.fn(([items]: unknown[]) =>
    (items as number[][]).reduce((total, [n]) => total + n, 0),
  );
  const itemFields = {
    name: "items",
    fields: () => ["amount"] as const,
  } as const;
  const Order = new EntityBuilder("Order", "orders", "id")
    .addRelation("items", {
      childEntity: "Item",
      array: true,
      condition: (o, i) => qe.eq(qe.field(o, "id"), qe.field(i, "order_id")),
    })
    .addRelation("tags", {
      childEntity: "Tag",
      array: true,
      condition: (o, t) => qe.eq(qe.field(o, "id"), qe.field(t, "order_id")),
    })
    .addField("total", gql.type("Int"), [itemFields], sum)
    .build();
  return { Item, Tag, Order, sum, amount, itemFields };
}

test("aggregates all related rows once per parent despite Cartesian join duplicates", async () => {
  const { Item, Tag, Order, sum, itemFields } = collectionEntities();
  rows([
    { "t0.id": 1, "t1.id": 10, "t1.amount": 2, "t2.id": 20, "t2.name": "a" },
    { "t0.id": 1, "t1.id": 10, "t1.amount": 2, "t2.id": 21, "t2.name": "b" },
    { "t0.id": 1, "t1.id": 11, "t1.amount": 3, "t2.id": 20, "t2.name": "a" },
    { "t0.id": 1, "t1.id": 11, "t1.amount": 3, "t2.id": 21, "t2.name": "b" },
    {
      "t0.id": 2,
      "t1.id": null,
      "t1.amount": null,
      "t2.id": null,
      "t2.name": null,
    },
  ]);
  await expect(
    createQueryRunner(
      { Item, Tag, Order },
      { client: getDbClient },
    )("Order").fetch({
      target: ["total", itemFields, { name: "tags", fields: () => ["name"] }],
    }),
  ).resolves.toEqual([
    {
      total: 10,
      items: [{ amount: 4 }, { amount: 6 }],
      tags: [{ name: "a" }, { name: "b" }],
    },
    { total: 0, items: [], tags: [] },
  ]);
  expect(sum).toHaveBeenCalledTimes(2);
  expect(sum).toHaveBeenNthCalledWith(1, [[[4], [6]]]);
  expect(sum).toHaveBeenNthCalledWith(2, [[]]);
});

test("resolves nested computed relations bottom-up", async () => {
  const { Item, Tag, Order } = collectionEntities();
  const totals = vi.fn(([orders]: unknown[]) =>
    (orders as number[][]).map(([total]) => total),
  );
  const Customer = new EntityBuilder("Customer", "customers", "id")
    .addRelation("orders", {
      childEntity: "Order",
      array: true,
      condition: (c, o) => qe.eq(qe.field(c, "id"), qe.field(o, "customer_id")),
    })
    .addField(
      "totals",
      gql.type("Int", true),
      [{ name: "orders", fields: () => ["total"] }],
      totals,
    )
    .build();
  rows([
    { "t0.id": 1, "t1.id": 2, "t2.id": 3, "t2.amount": 4 },
    { "t0.id": 1, "t1.id": 2, "t2.id": 4, "t2.amount": 5 },
    { "t0.id": 1, "t1.id": 3, "t2.id": null, "t2.amount": null },
  ]);
  await expect(
    createQueryRunner(
      { Customer, Item, Tag, Order },
      { client: getDbClient },
    )("Customer").fetch({
      target: ["totals"],
    }),
  ).resolves.toEqual([{ totals: [18, 0] }]);
  expect(totals).toHaveBeenCalledTimes(1);
});

test("evaluates dynamic relation selections once and supports nested object targets", async () => {
  const { Item, Tag, Order, itemFields } = collectionEntities();
  const fields = vi.fn(() => [itemFields]);
  const Customer = new EntityBuilder("Customer", "customers", "id")
    .addField("name", gql.type("String"))
    .addRelation("orders", {
      fieldName: "purchases",
      childEntity: "Order",
      array: true,
      condition: (c, o) => qe.eq(qe.field(c, "id"), qe.field(o, "customer_id")),
    })
    .build();
  rows([
    { "t0.id": 1, "t1.id": 2, "t2.id": 3, "t2.amount": 4 },
    { "t0.id": 1, "t1.id": 2, "t2.id": 4, "t2.amount": 5 },
  ]);
  const ctx = { tenant: 7 };
  await expect(
    createQueryRunner(
      { Customer, Item, Tag, Order },
      { client: getDbClient },
    )("Customer").fetch({
      ctx,
      target: [{ name: "orders", fields }],
    }),
  ).resolves.toEqual([
    { purchases: [{ items: [{ amount: 8 }, { amount: 10 }] }] },
  ]);
  expect(fields).toHaveBeenCalledTimes(1);
  expect(fields).toHaveBeenCalledWith(ctx);
});

test("uses collision-free composite identities and preserves null, bigint and object values", async () => {
  const stamp = new Date("2026-01-01T00:00:00Z");
  const payload = { stamp, values: [null, 1n] };
  const Entity = new EntityBuilder("E", "e", ["a", "b"])
    .addField("value", gql.type("String"), "value", ([value]) =>
      value === null ? null : payload,
    )
    .build();
  rows([
    { "t0.a": "a.b", "t0.b": "c", "t0.value": 1 },
    { "t0.a": "a", "t0.b": "b.c", "t0.value": null },
  ]);
  const result = await createQueryRunner(
    { E: Entity },
    { client: getDbClient },
  )("E").fetch({
    target: ["value"],
  });
  expect(result).toEqual([{ value: payload }, { value: null }]);
  expect(result[0].value).toBe(payload);
});

test("rejects cyclic computed-field dependencies before executing SQL", async () => {
  const E = new EntityBuilder("E", "e", "id")
    .addRelation("parent", {
      childEntity: "E",
      array: false,
      condition: (a, b) => qe.eq(qe.field(a, "parent_id"), qe.field(b, "id")),
    })
    .addField("recursive", gql.type("String"), [
      { name: "parent", fields: () => ["recursive"] },
    ])
    .build();
  const rawQuery = rows([]);
  await expect(
    createQueryRunner(
      { E },
      { client: getDbClient },
    )("E").fetch({ target: ["recursive"] }),
  ).rejects.toThrow(/cyclic/i);
  expect(rawQuery).not.toHaveBeenCalled();
});

test("keeps root identities distinct when they have the same displayed fields", async () => {
  const E = new EntityBuilder("E", "e", "id")
    .addField("name", gql.type("String"))
    .build();
  rows([
    { "t0.id": 0n, "t0.name": "same" },
    { "t0.id": 1n, "t0.name": "same" },
  ]);
  await expect(
    createQueryRunner(
      { E },
      { client: getDbClient },
    )("E").fetch({ target: ["name"] }),
  ).resolves.toEqual([{ name: "same" }, { name: "same" }]);
});

test("preserves present-null related values and distinguishes typed identity values", async () => {
  const User = new EntityBuilder("User", "users", "id")
    .addField("name", gql.type("String", false, true))
    .build();
  const Post = new EntityBuilder("Post", "posts", "id")
    .addRelation("author", {
      childEntity: "User",
      array: false,
      condition: (p, u) => qe.eq(qe.field(p, "author_id"), qe.field(u, "id")),
    })
    .addField("values", gql.type("String"), [
      { name: "author", fields: () => ["name"] },
    ])
    .build();
  rows([
    { "t0.id": 1, "t1.id": 0, "t1.name": null },
    { "t0.id": "1", "t1.id": null, "t1.name": null },
    { "t0.id": 1n, "t1.id": 1, "t1.name": "Alice" },
  ]);
  await expect(
    createQueryRunner(
      { Post, User },
      { client: getDbClient },
    )("Post").fetch({
      target: ["values"],
    }),
  ).resolves.toEqual([
    { values: [null] },
    { values: null },
    { values: ["Alice"] },
  ]);
});

test("rejects a single relation that actually contains multiple identities", async () => {
  const { User, post } = entities();
  const Post = post.addField("values", gql.type("String"), [author]).build();
  rows([
    { "t0.id": 1, "t1.id": 1, "t1.first": "A", "t1.last": "B" },
    { "t0.id": 1, "t1.id": 2, "t1.first": "C", "t1.last": "D" },
    { "t0.id": 1, "t1.id": 2, "t1.first": "C", "t1.last": "D" },
    { "t0.id": 1, "t1.id": 3, "t1.first": "E", "t1.last": "F" },
  ]);
  await expect(
    createQueryRunner(
      { Post, User },
      { client: getDbClient },
    )("Post").fetch({
      target: ["values"],
    }),
  ).rejects.toThrow("Expected a single related User, received 3 identities");
});

test("propagates nested resolver failures", async () => {
  const error = new Error("child resolver failed");
  const { post } = entities();
  const User = new EntityBuilder("User", "users", "id")
    .addField("fullName", gql.type("String"), "name", () => {
      throw error;
    })
    .build();
  const Post = post.addField("values", gql.type("String"), [author]).build();
  rows([{ "t0.id": 1, "t1.id": 2, "t1.name": "Alice" }]);
  await expect(
    createQueryRunner(
      { Post, User },
      { client: getDbClient },
    )("Post").fetch({
      target: ["values"],
    }),
  ).rejects.toBe(error);
});

test("quotes joins, reuses a relation join, and avoids the root's table alias", async () => {
  const { User, post } = entities();
  const Post = post.addField("values", gql.type("String"), [author]).build();
  const rawQuery = rows([]);
  await expect(
    createQueryRunner(
      { Post, User },
      { client: getDbClient },
    )("Post").fetch({
      alias: "t1",
      target: ["values", author],
    }),
  ).resolves.toEqual([]);
  const sql = rawQuery.mock.calls[0][0];
  expect(sql).toContain("FROM `posts` `t1` LEFT JOIN `users` `t2` ON");
  expect(sql.match(/LEFT JOIN/g)).toHaveLength(1);
});

test("rejects colliding explicit aliases before executing SQL", async () => {
  const { User, post } = entities();
  const Post = post.build();
  const rawQuery = rows([]);
  await expect(
    createQueryRunner(
      { Post, User },
      { client: getDbClient },
    )("Post").fetch({
      alias: "p",
      target: [{ ...author, tableAlias: "p" }],
    }),
  ).rejects.toThrow("Duplicate table alias");
  expect(rawQuery).not.toHaveBeenCalled();
});

test("entity fields hydrate selected nested objects and lists, preserving empty values", async () => {
  const Profile = new EntityBuilder("Profile", "profiles", "id")
    .addField(
      "name",
      gql.type("String"),
      ["first", "last"],
      ([first, last]) => `${first} ${last}`,
    )
    .build();
  const User = new EntityBuilder("User", "users", "id")
    .addEntityField("profile", Profile, {
      condition: (u, p) => qe.eq(qe.field(u, "profile_id"), qe.field(p, "id")),
    })
    .build();
  const Group = new EntityBuilder("Group", "groups", "id")
    .addEntityField("users", User, {
      array: true,
      condition: (g, u) => qe.eq(qe.field(g, "id"), qe.field(u, "group_id")),
    })
    .build();
  rows([
    {
      "t0.id": 1,
      "t1.id": 10,
      "t2.id": 100,
      "t2.first": "Alice",
      "t2.last": "Smith",
    },
    {
      "t0.id": 1,
      "t1.id": 10,
      "t2.id": 100,
      "t2.first": "Alice",
      "t2.last": "Smith",
    },
    {
      "t0.id": 1,
      "t1.id": 11,
      "t2.id": null,
      "t2.first": null,
      "t2.last": null,
    },
    {
      "t0.id": 2,
      "t1.id": null,
      "t2.id": null,
      "t2.first": null,
      "t2.last": null,
    },
  ]);
  const builder = new GQLBuilder().addEntity(Group, User, Profile);
  await expect(
    createQueryRunner(builder.entities, { client: getDbClient })("Group").fetch(
      {
        target: [
          {
            name: "users",
            fields: () => [{ name: "profile", fields: () => ["name"] }],
          },
        ],
      },
    ),
  ).resolves.toEqual([
    { users: [{ profile: { name: "Alice Smith" } }, { profile: null }] },
    { users: [] },
  ]);
});

test("merges repeated relation selections recursively without rerunning scalar resolvers", async () => {
  const { User, post, fullName } = entities();
  const Post = post.build();
  rows([
    {
      "t0.id": 1,
      "t0.title": "post",
      "t1.id": 10,
      "t1.first": "Alice",
      "t1.last": "Smith",
    },
  ]);
  const first = vi.fn(() => ["fullName"] as const);
  const second = vi.fn(() => ["first"] as const);
  await expect(
    createQueryRunner(
      { User, Post },
      { client: getDbClient },
    )("Post").fetch({
      target: [
        "title",
        "title",
        { name: "author", fields: first },
        { name: "author", fields: second },
      ],
    }),
  ).resolves.toEqual([
    { title: "post", author: { fullName: "Alice Smith", first: "Alice" } },
  ]);
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).toHaveBeenCalledTimes(1);
  expect(fullName).toHaveBeenCalledTimes(1);
});

test("typed related computed fields receive decoded child tuples and nullable single inputs", async () => {
  const Item = new EntityBuilder("Item", "items", "id")
    .addComputedField(
      "value",
      gql.type("Int"),
      [fieldInput.column("value", Number)],
      ([value]) => value,
    )
    .build();
  const Parent = new EntityBuilder("Parent", "parents", "id")
    .addEntityField("items", Item, {
      array: true,
      condition: (p, c) => qe.eq(qe.field(p, "id"), qe.field(c, "parent_id")),
    })
    .addEntityField("selected", Item, {
      condition: (p, c) => qe.eq(qe.field(p, "selected_id"), qe.field(c, "id")),
    })
    .addRelatedField(
      "total",
      gql.type("Int"),
      "items",
      Item,
      ["value"],
      (values) => values.reduce((sum, [value]) => sum + value, 0),
    )
    .addRelatedField(
      "selectedValue",
      gql.type("Int", false, true),
      "selected",
      Item,
      ["value"],
      (value) => value?.[0] ?? null,
    )
    .build();
  rows([
    {
      "t0.id": 1,
      "t1.id": 10,
      "t1.value": "2",
      "t2.id": null,
      "t2.value": null,
    },
    {
      "t0.id": 1,
      "t1.id": 11,
      "t1.value": "3",
      "t2.id": null,
      "t2.value": null,
    },
  ]);
  await expect(
    createQueryRunner(
      { Parent, Item },
      { client: getDbClient },
    )("Parent").fetch({
      target: ["total", "selectedValue"],
    }),
  ).resolves.toEqual([{ total: 5, selectedValue: null }]);
});

test("a missing relation condition cannot silently join every visible child", async () => {
  const Child = new EntityBuilder("Child", "children", "id")
    .addField("id", gql.type("Int"))
    .softDelete()
    .build();
  const Parent = new EntityBuilder("Parent", "parents", "id")
    .addEntityField("children", Child, {
      array: true,
      condition: () => undefined as never,
    })
    .build();
  const rawQuery = vi.fn();
  const runner = createQueryRunner(
    { Parent, Child },
    { client: { rawQuery, rawCommand: vi.fn() } },
  );
  await expect(
    runner("Parent").fetch({
      target: [{ name: "children", fields: () => [] }],
    }),
  ).rejects.toThrow("must return a SQL condition");
  expect(rawQuery).not.toHaveBeenCalled();
});

test("fetchPage limits parent identities and preserves every child of a returned parent", async () => {
  const { Item, Tag, Order, itemFields } = collectionEntities();
  const rawQuery = vi
    .fn()
    .mockResolvedValueOnce([[1], [2]])
    .mockResolvedValueOnce([
      [2, 10, 1],
      [3, 11, 1],
      [4, 12, 2],
    ]);
  const runner = createQueryRunner(
    { Item, Tag, Order },
    { client: { rawQuery, rawCommand: vi.fn() } },
  );
  await expect(
    runner("Order").fetchPage({ target: [itemFields], limit: 1 }),
  ).resolves.toEqual({
    items: [{ items: [{ amount: 4 }, { amount: 6 }] }],
    hasNextPage: true,
  });
  expect(rawQuery.mock.calls[0][0]).toMatch(/LIMIT 2$/);
  expect(rawQuery.mock.calls[1][0]).not.toContain("LIMIT");
});

test("a parent deleted during hydration cannot discard the continuation cursor", async () => {
  const { Item, Tag, Order, itemFields } = collectionEntities();
  const rawQuery = vi
    .fn()
    .mockResolvedValueOnce([[1], [2]]) // parent keys, including lookahead
    .mockResolvedValueOnce([]) // parent 1 was deleted before loading its children
    .mockResolvedValueOnce([[2]])
    .mockResolvedValueOnce([[4, 12, 2]]);
  const orders = createQueryRunner(
    { Item, Tag, Order },
    { client: { rawQuery, rawCommand: vi.fn() } },
  )("Order");
  const args = { target: orders.select([itemFields]), limit: 1 };
  const first = await orders.fetchCursorPage(args);
  expect(first).toEqual({
    items: [],
    hasNextPage: true,
    nextCursor: expect.any(String),
  });
  await expect(
    orders.fetchCursorPage({ ...args, after: first.nextCursor }),
  ).resolves.toEqual({
    items: [{ items: [{ amount: 8 }] }],
    hasNextPage: false,
    nextCursor: null,
  });
  expect(rawQuery.mock.calls[2][0]).not.toContain("OFFSET");
});
