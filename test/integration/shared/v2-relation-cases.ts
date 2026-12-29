import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { DBClient } from "@kataori/db";
import { QExpr as qe } from "@kataori/db";
import { MysqlClient, MysqlPoolClient } from "@kataori/db/mysql";
import { PostgresClient } from "@kataori/db/postgres";
import { graphql } from "graphql";
import { EntityBuilder } from "../../../packages/entity/src/builder/EntityBuilder.js";
import { GQLBuilder } from "../../../packages/entity/src/builder/GQLBuilder.js";
import { gql } from "../../../packages/entity/src/builder/gql.js";
import type { QueryRunner } from "../../../packages/entity/src/index.js";
import { createKataori } from "../../../packages/entity/src/Kataori.js";
import { EntityNotFoundError } from "../../../packages/entity/src/runner/EntityNotFoundError.js";
import { createQueryRunner } from "../../../packages/entity/src/runner/QueryRunner.js";
import {
  mysqlTestPort,
  postgresTestPort,
} from "../../helpers/databasePorts.js";
import { verifyProjectAccess } from "./project-access-cases.js";
import { verifyV2Aggregates } from "./v2-aggregate-cases.js";
import { verifyV2AsyncContext } from "./v2-async-context-cases.js";
import { verifyV2CursorPages } from "./v2-cursor-page-cases.js";
import { verifyV2FindById } from "./v2-find-by-id-cases.js";
import { verifyV2Inspection } from "./v2-inspection-cases.js";
import {
  verifyV2CompositeNestedWrites,
  verifyV2NestedWrites,
} from "./v2-nested-write-cases.js";
import { verifyV2Scopes } from "./v2-scope-cases.js";
import { verifyTenantAggregatePages } from "./v2-tenant-aggregate-cases.js";
import { verifyV2Writes } from "./v2-write-cases.js";
import { verifyV2WriteSettings } from "./v2-write-settings-cases.js";

export async function verifyV2Relations(dialect: "mysql" | "postgres") {
  const database = `kataori_v2_${randomUUID().replaceAll("-", "")}`;
  const settings =
    dialect === "mysql"
      ? {
          host: process.env.TEST_DB_HOST ?? "127.0.0.1",
          port: mysqlTestPort,
          user: process.env.TEST_DB_USER ?? "root",
          password: process.env.TEST_DB_PASSWORD ?? "",
        }
      : {
          host: process.env.TEST_PG_HOST ?? "127.0.0.1",
          port: postgresTestPort,
          user: process.env.TEST_PG_USER ?? "postgres",
          password: process.env.TEST_PG_PASSWORD ?? "",
        };
  const admin =
    dialect === "mysql"
      ? new MysqlClient(settings)
      : new PostgresClient({ ...settings, database: "postgres" });
  let created = false;
  let client: DBClient | undefined;
  try {
    await admin.rawCommand(`CREATE DATABASE ${admin.sql.escapeId(database)}`);
    created = true;
    client =
      dialect === "mysql"
        ? new MysqlPoolClient({ ...settings, database })
        : new PostgresClient({ ...settings, database });
    for (const sql of [
      "CREATE TABLE customers (id INT PRIMARY KEY, first_name TEXT, last_name TEXT)",
      "CREATE TABLE orders (id INT PRIMARY KEY, customer_id INT)",
      "CREATE TABLE items (id INT PRIMARY KEY, order_id INT, amount DECIMAL(38,18))",
      "CREATE TABLE tags (id INT PRIMARY KEY, order_id INT, label TEXT)",
      "INSERT INTO customers VALUES (1, 'Alice', 'Smith'), (2, 'Bob', 'Jones')",
      "INSERT INTO orders VALUES (10, 1), (11, 1), (12, 2), (13, NULL)",
      "INSERT INTO items VALUES (20, 10, 2.5), (21, 10, 3.5), (22, 11, 4.0)",
      "INSERT INTO tags VALUES (30, 10, 'a'), (31, 10, 'b')",
    ])
      await client.rawCommand(sql);
    await verifyV2Aggregates(client, dialect);
    await verifyTenantAggregatePages(client);
    const Item = new EntityBuilder("Item", "items", "id")
      .addColumn("amount", gql.type("String"), String)
      .addColumn("doubled", gql.type("Float"), (n) => Number(n) * 2, "amount")
      .build();
    const Tag = new EntityBuilder("Tag", "tags", "id")
      .addField("label", gql.type("String"))
      .build();
    const Customer = new EntityBuilder("Customer", "customers", "id")
      .addField(
        "fullName",
        gql.type("String"),
        ["first_name", "last_name"],
        ([first, last]) => `${first} ${last}`,
      )
      .addEntityField("orders", "Order", {
        array: true,
        condition: (c, o) =>
          qe.eq(qe.field(c, "id"), qe.field(o, "customer_id")),
      })
      .addField(
        "grandTotal",
        gql.type("Float"),
        [{ name: "orders", fields: () => ["total"] }],
        ([orders]) =>
          (orders as number[][]).reduce((sum, [total]) => sum + total, 0),
      )
      .build();
    const Order = new EntityBuilder("Order", "orders", "id")
      .addField("id", gql.type("ID"))
      .addEntityField("customer", Customer, {
        array: false,
        condition: (o, c) =>
          qe.eq(qe.field(o, "customer_id"), qe.field(c, "id")),
      })
      .addEntityField("items", Item, {
        array: true,
        condition: (o, i) => qe.eq(qe.field(o, "id"), qe.field(i, "order_id")),
      })
      .addRelation("tags", {
        childEntity: "Tag",
        array: true,
        condition: (o, t) => qe.eq(qe.field(o, "id"), qe.field(t, "order_id")),
      })
      .addField(
        "customerName",
        gql.type("String", false, true),
        [{ name: "customer", fields: () => ["fullName"] }],
        ([customer]) => (customer === null ? null : (customer as string[])[0]),
      )
      .addField(
        "total",
        gql.type("Float"),
        [{ name: "items", fields: () => ["doubled"] }],
        ([items]) =>
          (items as number[][]).reduce((sum, [amount]) => sum + amount, 0),
      )
      .build();
    const schema = new GQLBuilder().addEntity(Order, Item, Tag, Customer);
    assert.match(schema.toString(), /customer: Customer/);
    assert.match(schema.toString(), /items: \[Item!\]!/);
    const runner = createQueryRunner(schema.entities, { client });
    const result = await runner("Order").fetch({
      target: [
        "id",
        "customerName",
        "total",
        { name: "items", fields: () => ["amount", "doubled"] },
        { name: "tags", fields: () => ["label"] },
      ],
    });
    result.sort((a, b) => Number(a.id) - Number(b.id));
    for (const row of result) {
      (row.items as { doubled: number }[]).sort(
        (a, b) => a.doubled - b.doubled,
      );
      (row.tags as { label: string }[]).sort((a, b) =>
        a.label.localeCompare(b.label),
      );
    }
    assert.deepEqual(result, [
      {
        id: 10,
        customerName: "Alice Smith",
        total: 12,
        items: [
          { amount: "2.500000000000000000", doubled: 5 },
          { amount: "3.500000000000000000", doubled: 7 },
        ],
        tags: [{ label: "a" }, { label: "b" }],
      },
      {
        id: 11,
        customerName: "Alice Smith",
        total: 8,
        items: [{ amount: "4.000000000000000000", doubled: 8 }],
        tags: [],
      },
      { id: 12, customerName: "Bob Jones", total: 0, items: [], tags: [] },
      { id: 13, customerName: null, total: 0, items: [], tags: [] },
    ]);
    const customers = await runner("Customer").fetch({
      target: [
        "fullName",
        "grandTotal",
        {
          name: "orders",
          fields: () => ["total", { name: "items", fields: () => ["doubled"] }],
        },
      ],
    });
    customers.sort((a, b) =>
      String(a.fullName).localeCompare(String(b.fullName)),
    );
    for (const row of customers) {
      (row.orders as { total: number; items: { doubled: number }[] }[]).sort(
        (a, b) => b.total - a.total,
      );
      for (const order of row.orders as { items: { doubled: number }[] }[])
        order.items.sort((a, b) => a.doubled - b.doubled);
    }
    assert.deepEqual(customers, [
      {
        fullName: "Alice Smith",
        grandTotal: 20,
        orders: [
          { total: 12, items: [{ doubled: 5 }, { doubled: 7 }] },
          { total: 8, items: [{ doubled: 8 }] },
        ],
      },
      {
        fullName: "Bob Jones",
        grandTotal: 0,
        orders: [{ total: 0, items: [] }],
      },
    ]);

    // Execute GraphQL through the root using a transaction-owned client.
    const graphTx = await client.transaction();
    try {
      const app = createKataori({ entities: schema.entities, client: graphTx })
        .entityQuery("orders", {
          entity: "Order",
          args: {
            limit: gql.type("Int", false, true),
            offset: gql.type("Int", false, true),
          },
          query: ({ args }) => ({
            limit: args.limit ?? 1,
            offset: args.offset ?? 0,
            sort: [qe.sort(qe.field("t0", "id"), "ASC")],
          }),
        })
        .mutation("rename", {
          type: gql.type("Boolean"),
          args: { name: gql.type("String") },
          resolve: async ({ args }) => {
            await graphTx.rawCommand(
              `UPDATE customers SET first_name = ${graphTx.sql.escape(args.name)} WHERE id = 1`,
            );
            return true;
          },
        });
      const graph = app.build().schema;
      const mutation = await graphql({
        schema: graph,
        source: 'mutation { rename(name:"Changed") }',
      });
      assert.equal(mutation.errors, undefined);
      const response = await graphql({
        schema: graph,
        source:
          "query($show:Boolean!) { rows:orders(limit:1,offset:1) { ...OrderFields customerName items @include(if:$show) { amount doubled } } } fragment OrderFields on Order { id total }",
        variableValues: { show: true },
      });
      assert.equal(response.errors, undefined);
      assert.deepEqual(JSON.parse(JSON.stringify(response.data)), {
        rows: [
          {
            id: "11",
            total: 8,
            customerName: "Changed Smith",
            items: [{ amount: "4.000000000000000000", doubled: 8 }],
          },
        ],
      });
    } finally {
      await graphTx.rollback();
    }

    // Arbitrary SQL must see the same qualifying rows for every page/batch size.
    const WindowOrder = new EntityBuilder("WindowOrder", "orders", "id")
      .addField("id", gql.type("ID"))
      .addField(
        "joinedCount",
        gql.type("Int"),
        [qe.raw("COUNT(*) OVER ()")],
        ([n]) => Number(n),
      )
      .addField(
        "position",
        gql.type("Int"),
        (_, alias) => [
          qe.raw(
            `DENSE_RANK() OVER (ORDER BY ${client!.sql.escapeId(alias)}.${client!.sql.escapeId("id")})`,
          ),
        ],
        ([n]) => Number(n),
      )
      .addEntityField("items", Item, {
        array: true,
        condition: (o, i) => qe.eq(qe.field(o, "id"), qe.field(i, "order_id")),
      })
      .addEntityField("tags", Tag, {
        array: true,
        condition: (o, t) => qe.eq(qe.field(o, "id"), qe.field(t, "order_id")),
      })
      .build();
    const windowArgs = {
      entity: "WindowOrder" as const,
      target: [
        "id",
        "joinedCount",
        "position",
        { name: "items", fields: () => ["doubled"] as const },
        { name: "tags", fields: () => ["label"] as const },
      ] as const,
      sort: [
        qe.sort(qe.field("t0", "id"), "ASC"),
        qe.sort(qe.field("t1", "id"), "ASC"),
        qe.sort(qe.field("t2", "id"), "ASC"),
      ],
    };
    const windowEntities = { WindowOrder, Item, Tag };
    for (const batchSize of [1, 500]) {
      for (const relationStrategy of ["batch", "joined"] as const) {
        const windowRunner: QueryRunner<typeof windowEntities> =
          createQueryRunner(windowEntities, {
            client,
            batchSize,
            relationStrategy,
          });
        const all = await windowRunner(windowArgs.entity).fetch(windowArgs);
        assert.deepEqual(
          all.map((row) => row.joinedCount),
          [7, 7, 7, 7],
        );
        assert.deepEqual(
          await windowRunner(windowArgs.entity).fetch({
            ...windowArgs,
            limit: 2,
          }),
          all.slice(0, 2),
        );
        assert.deepEqual(
          await windowRunner(windowArgs.entity).fetch({
            ...windowArgs,
            limit: 1,
            offset: 1,
          }),
          all.slice(1, 2),
        );
        const filtered = await windowRunner(windowArgs.entity).fetch({
          ...windowArgs,
          limit: 1,
          where: qe.gte(qe.field("t0", "id"), qe.value(11)),
        });
        assert.equal(filtered[0].id, 11);
        assert.equal(filtered[0].joinedCount, 3);
        assert.equal(filtered[0].position, 1);
        // A child predicate still qualifies parents without truncating their collections.
        const related = await windowRunner(windowArgs.entity).fetch({
          ...windowArgs,
          limit: 1,
          where: qe.eq(qe.field("t1", "amount"), qe.value(2.5)),
        });
        assert.equal(related[0].joinedCount, 4);
        assert.equal(related[0].items.length, 2);
        assert.equal(related[0].tags.length, 2);
        assert.deepEqual(
          await windowRunner(windowArgs.entity).fetch({
            ...windowArgs,
            limit: 1,
            offset: 99,
          }),
          [],
        );
      }
    }

    // Parent limits must not truncate children or related computed totals.
    const target = [
      "id",
      "total",
      { name: "items", fields: () => ["doubled"] as const },
      { name: "tags", fields: () => ["label"] as const },
    ] as const;
    const injected = createQueryRunner(schema.entities, {
      client,
      batchSize: 1,
    });
    const page = await injected("Order").fetch({
      target,
      limit: 1,
      sort: [qe.sort(qe.field("t0", "id"), "ASC")],
    });
    assert.equal(page.length, 1);
    assert.equal(page[0].id, 10);
    assert.equal(page[0].total, 12);
    assert.equal(page[0].items.length, 2);
    assert.equal(page[0].tags.length, 2);
    const next = await injected("Order").fetch({
      target,
      limit: 1,
      offset: 1,
      sort: [qe.sort(qe.field("t0", "id"), "ASC")],
    });
    assert.equal(next[0].id, 11);
    assert.equal(next[0].total, 8);
    assert.deepEqual(await injected("Order").fetch({ target, limit: 0 }), []);
    assert.deepEqual(
      await injected("Order").fetch({ target, limit: 1, offset: 99 }),
      [],
    );
    // Filtering a related row qualifies the parent and still returns its full collection.
    const filtered = await injected("Order").fetch({
      target,
      limit: 1,
      where: qe.eq(qe.field("t2", "label"), qe.value("a")),
      sort: [qe.sort(qe.field("t1", "amount"), "DESC")],
    });
    assert.equal(filtered[0].id, 10);
    assert.equal(filtered[0].total, 12);
    assert.equal(filtered[0].tags.length, 2);
    // Joining and batching have the same values, including multiple parent batches.
    const joined = createQueryRunner(schema.entities, {
      client,
      relationStrategy: "joined",
      batchSize: 1,
    });
    const joinedPage = await joined("Order").fetch({
      target,
      limit: 1,
      sort: [qe.sort(qe.field("t0", "id"), "ASC")],
    });
    assert.deepEqual(joinedPage, page);
    const details = injected("Order").select([
      "id",
      "total",
      { name: "items", fields: () => ["amount", "doubled"] },
    ]);
    const one = await injected("Order").fetchOneOrThrow({
      target: details,
      where: qe.eq(qe.field("t0", "id"), qe.value(10)),
    });
    one.items.sort((a, b) => a.doubled - b.doubled);
    assert.deepEqual(one, {
      id: 10,
      total: 12,
      items: [
        { amount: "2.500000000000000000", doubled: 5 },
        { amount: "3.500000000000000000", doubled: 7 },
      ],
    });
    assert.deepEqual(
      await injected("Order").fetchPage({ target: details, limit: 1 }),
      { items: [one], hasNextPage: true },
    );
    const cursorPage = await injected("Order").fetchCursorPage({
      target: details,
      limit: 1,
    });
    assert.deepEqual(cursorPage.items, [one]);
    assert.ok(cursorPage.nextCursor);
    const continued = await joined("Order").fetchCursorPage({
      target: details,
      limit: 1,
      after: cursorPage.nextCursor,
    });
    assert.equal(continued.items[0].id, 11);
    assert.equal(continued.items[0].items.length, 1);
    const orderedArgs = {
      target: details,
      limit: 1,
      orderBy: [{ column: "customer_id", direction: "ASC" as const }],
      where: qe.gt(qe.field("t1", "amount"), qe.value(0)),
    };
    const ordered = await injected("Order").fetchCursorPage(orderedArgs);
    assert.deepEqual(ordered.items, [one]);
    assert.ok(ordered.nextCursor);
    const orderedNext = await injected("Order").fetchCursorPage({
      ...orderedArgs,
      after: ordered.nextCursor,
    });
    assert.equal(orderedNext.items[0].id, 11);
    assert.equal(orderedNext.nextCursor, null);
    const second = await injected("Order").fetchOne({
      target: details,
      sort: [qe.sort(qe.field("t0", "id"), "ASC")],
      offset: 1,
    });
    assert.equal(second?.id, 11);
    assert.equal(second?.total, 8);
    const absent = {
      entity: "Order" as const,
      target: details,
      where: qe.eq(qe.field("t0", "id"), qe.value(-1)),
    };
    assert.equal(await injected("Order").fetchOne(absent), null);
    await assert.rejects(
      injected("Order").fetchOneOrThrow(absent),
      EntityNotFoundError,
    );
    const singleApp = createKataori({
      entities: schema.entities,
      client,
    }).entityQueryOne("order", {
      entity: "Order",
      args: { id: gql.type("Int") },
      query: ({ args }) => ({
        where: qe.eq(qe.field("t0", "id"), qe.value(args.id)),
      }),
    });
    const singleResult = await graphql({
      schema: singleApp.build().schema,
      source:
        "{ order(id:10) { id items { doubled } } missing:order(id:-1){id} }",
    });
    assert.equal(singleResult.errors, undefined);
    assert.equal(singleResult.data?.missing, null);
    const orderData = singleResult.data?.order as {
      id: string;
      items: { doubled: number }[];
    };
    assert.equal(orderData.id, "10");
    assert.deepEqual(
      orderData.items.map((item) => item.doubled).sort((a, b) => a - b),
      [5, 7],
    );

    const transaction = await client.transaction();
    try {
      await transaction.rawCommand(
        "UPDATE orders SET customer_id = NULL WHERE id = 10",
      );
      const txRunner = injected.withClient(transaction);
      const txRow = await txRunner("Order").fetchOneOrThrow({
        target: ["id", { name: "customer", fields: () => ["fullName"] }],
        where: qe.eq(qe.field("t0", "id"), qe.value(10)),
        lock: "FOR UPDATE",
      });
      assert.deepEqual(txRow, { id: 10, customer: null });
    } finally {
      await transaction.rollback();
    }
    assert.deepEqual(
      await injected("Order").fetch({
        target: ["customerName"],
        where: qe.eq(qe.field("t0", "id"), qe.value(10)),
      }),
      [{ customerName: "Alice Smith" }],
    );

    await client.rawCommand(
      "CREATE TABLE composite_parent (tenant VARCHAR(80), id INT, PRIMARY KEY (tenant,id))",
    );
    await client.rawCommand(
      "CREATE TABLE composite_child (id INT PRIMARY KEY, tenant VARCHAR(80), parent_id INT, value INT)",
    );
    const tenant = "a'\\b";
    await client.rawCommand(
      `INSERT INTO composite_parent VALUES (${client.sql.escape(tenant)},1),('z',1)`,
    );
    await client.rawCommand(
      `INSERT INTO composite_child VALUES (1,${client.sql.escape(tenant)},1,2),(2,${client.sql.escape(tenant)},1,3),(3,'z',1,4)`,
    );
    const CompositeChild = new EntityBuilder(
      "CompositeChild",
      "composite_child",
      "id",
    )
      .addField("value", gql.type("Int"))
      .build();
    const CompositeParent = new EntityBuilder(
      "CompositeParent",
      "composite_parent",
      ["tenant", "id"],
    )
      .addField("tenant", gql.type("String"))
      .addField(
        "joinedCount",
        gql.type("Int"),
        [qe.raw("COUNT(*) OVER ()")],
        ([n]) => Number(n),
      )
      .addEntityField("children", CompositeChild, {
        array: true,
        condition: (p, c) =>
          qe.and(
            qe.eq(qe.field(p, "tenant"), qe.field(c, "tenant")),
            qe.eq(qe.field(p, "id"), qe.field(c, "parent_id")),
          ),
      })
      .build();
    const composites = createQueryRunner(
      { CompositeParent, CompositeChild },
      { client },
    );
    const compositeTarget = [
      "tenant",
      { name: "children", fields: () => ["value"] as const },
    ] as const;
    assert.deepEqual(
      await composites("CompositeParent").fetch({
        target: compositeTarget,
        limit: 1,
        sort: [qe.sort(qe.field("t0", "tenant"), "ASC")],
      }),
      [{ tenant, children: [{ value: 2 }, { value: 3 }] }],
    );
    assert.deepEqual(
      await composites("CompositeParent").fetch({
        target: compositeTarget,
        limit: 1,
        offset: 1,
        sort: [qe.sort(qe.field("t0", "tenant"), "ASC")],
      }),
      [{ tenant: "z", children: [{ value: 4 }] }],
    );
    assert.deepEqual(
      await composites("CompositeParent").fetch({
        target: [...compositeTarget, "joinedCount"],
        where: qe.eq(qe.field("t0", "tenant"), qe.value(tenant)),
        limit: 1,
      }),
      [{ tenant, children: [{ value: 2 }, { value: 3 }], joinedCount: 2 }],
    );

    // A hundred children in each of two independent collections: 201 fetched rows,
    // not 10,000 joined rows (one identity row plus two batches of 100 children).
    await client.rawCommand("INSERT INTO orders VALUES (99, NULL)");
    await client.rawCommand(
      "INSERT INTO items VALUES " +
        Array.from({ length: 100 }, (_, i) => `(${1000 + i},99,1.0)`).join(","),
    );
    await client.rawCommand(
      "INSERT INTO tags VALUES " +
        Array.from({ length: 100 }, (_, i) => `(${2000 + i},99,'tag')`).join(
          ",",
        ),
    );
    let fetchedRows = 0;
    const connection = client;
    const counted = {
      dialect: connection.dialect,
      sql: connection.sql,
      rawCommand: connection.rawCommand.bind(connection),
      rawQuery: async (...args: Parameters<typeof connection.rawQuery>) => {
        const records = await connection.rawQuery(...args);
        fetchedRows += records.length;
        return records;
      },
    };
    const large = await createQueryRunner(schema.entities, {
      client: counted,
    })("Order").fetch({
      target,
      where: qe.eq(qe.field("t0", "id"), qe.value(99)),
    });
    assert.equal(large[0].items.length, 100);
    assert.equal(large[0].tags.length, 100);
    assert.equal(large[0].total, 200);
    assert.equal(fetchedRows, 201);
    await verifyV2CursorPages(client);
    await verifyV2Scopes(client);
    await verifyProjectAccess(client);
    await verifyV2Inspection(client);
    await verifyV2AsyncContext(client);
    await verifyV2Writes(client);
    await verifyV2NestedWrites(client);
    await verifyV2CompositeNestedWrites(client);
    await verifyV2FindById(client);
    await verifyV2WriteSettings(client);
  } finally {
    try {
      await client?.release();
    } finally {
      try {
        if (created)
          await admin.rawCommand(
            `DROP DATABASE ${admin.sql.escapeId(database)}`,
          );
      } finally {
        await admin.release();
      }
    }
  }
}
