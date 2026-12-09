import assert from "node:assert/strict";
import { type DBClient, qe, type SQLExecutor } from "@kataori/db";
import { graphql } from "graphql";
import {
  type AggregatePageStrategy,
  aggregatePageStrategy,
  createKataori,
  createQueryRunner,
  EntityBuilder,
  gql,
} from "../../../packages/entity/src/index.js";

export async function verifyV2Aggregates(
  db: DBClient,
  dialect: "mysql" | "postgres",
) {
  if (dialect === "mysql")
    await db.rawCommand(
      "CREATE TABLE enum_items (id INT PRIMARY KEY, order_id INT, grade ENUM('z','a','b','c'))",
    );
  const client = await db.transaction();
  try {
    await client.rawCommand(
      "INSERT INTO items VALUES (23,10,100), (24,11,3.5), (25,12,NULL)",
    );
    const Item = new EntityBuilder("Item", "items", "id")
      .addColumn("id", gql.type("Int"), Number)
      .scope("visible", Number, ({ ctx, field }) =>
        qe.neq(field("id"), qe.value(ctx)),
      )
      .build();
    const numeric = gql.type("Float", false, true);
    const decode = (v: unknown) => (v === null ? null : Number(v));
    const Order = new EntityBuilder("Order", "orders", "id")
      .addColumn("id", gql.type("Int"), Number)
      .addField(
        "joinedRows",
        gql.type("Int"),
        [qe.raw("COUNT(*) OVER ()")],
        ([count]) => Number(count),
      )
      .addEntityField("items", Item, {
        array: true,
        condition: (o, i) => qe.eq(qe.field(o, "id"), qe.field(i, "order_id")),
      })
      .addAggregateField(
        "maximum",
        numeric,
        { relation: "items", op: "max", column: "amount" },
        decode,
      )
      .addAggregateField(
        "minimum",
        numeric,
        { relation: "items", op: "min", column: "amount" },
        decode,
      )
      .addAggregateField(
        "total",
        numeric,
        { relation: "items", op: "sum", column: "amount" },
        decode,
      )
      .addAggregateField(
        "mean",
        numeric,
        { relation: "items", op: "avg", column: "amount" },
        decode,
      )
      .addAggregateField(
        "rows",
        gql.type("Int"),
        { relation: "items", op: "count" },
        Number,
      )
      .addAggregateField(
        "values",
        gql.type("Int"),
        { relation: "items", op: "count", column: "amount" },
        Number,
      )
      .build();
    const statements: string[] = [];
    const recordingClient: SQLExecutor = {
      dialect,
      rawQuery(sql, options) {
        statements.push(sql);
        return client.rawQuery(sql, options);
      },
      rawCommand: client.rawCommand.bind(client),
    };
    const orders = createQueryRunner(
      { Order, Item },
      { client: recordingClient },
    )("Order");
    const ctx = 23;
    const all = await orders.fetch({
      ctx,
      alias: "__v2_aggregate",
      target: ["id", "maximum", "minimum", "total", "mean", "rows", "values"],
      sort: [qe.sort(qe.field("__v2_aggregate", "id"), "ASC")],
    });
    assert.deepEqual(all, [
      {
        id: 10,
        maximum: 3.5,
        minimum: 2.5,
        total: 6,
        mean: 3,
        rows: 2,
        values: 2,
      },
      {
        id: 11,
        maximum: 4,
        minimum: 3.5,
        total: 7.5,
        mean: 3.75,
        rows: 2,
        values: 2,
      },
      {
        id: 12,
        maximum: null,
        minimum: null,
        total: null,
        mean: null,
        rows: 1,
        values: 0,
      },
      {
        id: 13,
        maximum: null,
        minimum: null,
        total: null,
        mean: null,
        rows: 0,
        values: 0,
      },
    ]);
    const options = {
      ctx,
      limit: 1,
      orderBy: [
        { field: "maximum", direction: "DESC" },
        { column: "id", direction: "ASC" },
      ],
    } as const;
    const byMaximum = {
      ...options,
      orderBy: [{ field: "maximum", direction: "DESC" }],
      where: qe.gte(qe.field("t0", "id"), qe.value(10)),
      target: orders.select(["id", "maximum", "rows"]),
    } as const;
    const indexed = {
      ...byMaximum,
      aggregatePageStrategy: aggregatePageStrategy.childIndex,
    };
    const firstNull = {
      ...indexed,
      orderBy: [{ field: "maximum", direction: "DESC", nulls: "first" }],
    } as const;
    statements.length = 0;
    const missingMaximum = await orders.fetchCursorPage(firstNull);
    assert.equal(missingMaximum.items[0].maximum, null);
    assert.ok(
      statements.every((statement) => !statement.includes("__kataori_probe")),
    );
    assert.deepEqual(
      missingMaximum,
      await orders.fetchCursorPage({
        ...firstNull,
        aggregatePageStrategy: aggregatePageStrategy.standard,
      }),
    );
    const filtered = {
      ...indexed,
      orderBy: [{ field: "maximum", direction: "DESC", nulls: "last" }],
      where: ({ aggregate }) => qe.gte(aggregate("rows"), qe.value(0)),
    } as const satisfies Parameters<typeof orders.fetchCursorPage>[0];
    const compareFiltered = async (after: string | null, ctx: number) => {
      const reference = await orders.fetchCursorPage({
        ...filtered,
        ctx,
        after,
        aggregatePageStrategy: aggregatePageStrategy.standard,
      });
      statements.length = 0;
      const page = await orders.fetchCursorPage({ ...filtered, ctx, after });
      assert.deepEqual(page, reference);
      assert.equal(statements.length, 1);
      return { page, sql: statements[0] };
    };
    for (const context of [23, -1]) {
      let cursor: string | null = null;
      const ids: number[] = [];
      do {
        const { page, sql } = await compareFiltered(cursor, context);
        if (!cursor)
          assert.ok(
            sql.includes("__kataori_probe") &&
              sql.includes("CROSS JOIN LATERAL"),
          );
        ids.push(...page.items.map((row) => row.id));
        cursor = page.nextCursor;
      } while (cursor);
      assert.deepEqual(
        ids,
        context === 23 ? [11, 10, 13, 12] : [10, 11, 13, 12],
      );
    }
    for (const count of [0, 1, 3]) {
      const request = {
        ...filtered,
        where: ({ aggregate }) => qe.eq(aggregate("rows"), qe.value(count)),
      } satisfies typeof filtered;
      const reference = await orders.fetchCursorPage({
        ...request,
        aggregatePageStrategy: aggregatePageStrategy.standard,
      });
      assert.deepEqual(await orders.fetchCursorPage(request), reference);
    }
    const defaultNulls = { ...filtered, orderBy: byMaximum.orderBy };
    statements.length = 0;
    const withDefaultNulls = await orders.fetchCursorPage(defaultNulls);
    assert.equal(
      statements[0].includes("__kataori_probe"),
      dialect === "mysql",
    );
    assert.deepEqual(
      withDefaultNulls,
      await orders.fetchCursorPage({
        ...defaultNulls,
        aggregatePageStrategy: aggregatePageStrategy.standard,
      }),
    );
    const byFilteredMaximum = await orders.fetchCursorPage({
      ...filtered,
      where: ({ aggregate }) => qe.gte(aggregate("maximum"), qe.value(3)),
    });
    assert.deepEqual(
      byFilteredMaximum,
      await orders.fetchCursorPage({
        ...filtered,
        where: ({ aggregate }) => qe.gte(aggregate("maximum"), qe.value(3)),
        aggregatePageStrategy: aggregatePageStrategy.standard,
      }),
    );
    const fetchMaximum = (
      after: string | null,
      strategy: AggregatePageStrategy,
    ) =>
      orders.fetchCursorPage({
        ...byMaximum,
        after,
        aggregatePageStrategy: strategy,
      });
    type MaximumPage = Awaited<ReturnType<typeof fetchMaximum>>;
    let boundary: string | null = null;
    for (let page = 0; page < 4; page++) {
      const standard: MaximumPage = await fetchMaximum(
        boundary,
        aggregatePageStrategy.standard,
      );
      statements.length = 0;
      const optimized: MaximumPage = await fetchMaximum(
        boundary,
        aggregatePageStrategy.childIndex,
      );
      assert.deepEqual(optimized, standard);
      assert.equal(statements.length, 1);
      if (page === 0)
        assert.equal(
          statements[0].includes("__kataori_probe"),
          dialect === "mysql",
        );
      // Both strategies consume the other's cursor, including the NULL group.
      boundary = page % 2 ? optimized.nextCursor : standard.nextCursor;
      if (!boundary) break;
    }
    assert.equal(boundary, null);
    const first = await orders.fetchCursorPage({ ...options, target: ["id"] });
    let page = first;
    const ids = page.items.map((row) => row.id);
    while (page.nextCursor && ids.length <= all.length) {
      page = await orders.fetchCursorPage({
        ...options,
        target: ["id"],
        after: page.nextCursor,
      });
      ids.push(...page.items.map((row) => row.id));
    }
    assert.deepEqual(
      ids,
      dialect === "mysql" ? [11, 10, 12, 13] : [12, 13, 11, 10],
    );
    assert.ok(first.nextCursor);
    // Count only the visible children of the returned parent, never the
    // lookahead. Neither the order key nor the parent ID needs to be selected.
    const displayPage = (after: string | null) =>
      orders.fetchCursorPage({
        ctx,
        after,
        alias: "__v2_result",
        limit: 1,
        orderBy: [
          { field: "rows", direction: "DESC" },
          { column: "id", direction: "ASC" },
        ],
        target: ["values", "minimum"],
      });
    let displayCursor: string | null = null;
    for (const [i, expected] of [
      { values: 2, minimum: 2.5 },
      { values: 2, minimum: 3.5 },
      { values: 0, minimum: null },
      { values: 0, minimum: null },
    ].entries()) {
      statements.length = 0;
      const page: Awaited<ReturnType<typeof displayPage>> =
        await displayPage(displayCursor);
      assert.deepEqual(page.items, [expected]);
      assert.equal(statements.length, 1);
      if (i === 0) {
        const raw = await client.rawQuery(statements[0], { rowsAsArray: true });
        assert.equal(raw.length, 2);
        assert.equal(raw[1][0], null);
        assert.equal(raw[1][1], null);
      }
      assert.equal(page.hasNextPage, i < 3);
      displayCursor = page.nextCursor;
    }
    assert.equal(displayCursor, null);

    // A partially NULL composite identity must still match its root row
    // when evaluating the display-only aggregate.
    const Composite = new EntityBuilder("Composite", "orders", [
      "customer_id",
      "id",
    ])
      .addEntityField("items", Item, {
        array: true,
        condition: (o, i) => qe.eq(qe.field(o, "id"), qe.field(i, "order_id")),
      })
      .addAggregateField(
        "maximum",
        numeric,
        { relation: "items", op: "max", column: "amount" },
        decode,
      )
      .addAggregateField(
        "rows",
        gql.type("Int"),
        { relation: "items", op: "count" },
        Number,
      )
      .build();
    const composite = createQueryRunner(
      { Composite, Item },
      { client },
    )("Composite");
    const last = await composite.fetchCursorPage({
      ctx,
      limit: 2,
      where: ({ field }) => qe.eq(field("id"), qe.value(13)),
      orderBy: [{ field: "maximum" }],
      target: ["rows"],
    });
    assert.deepEqual(last, {
      items: [{ rows: 0 }],
      hasNextPage: false,
      nextCursor: null,
    });

    // Use two projected aggregates on both sides of a cursor boundary.
    const mixed = {
      ctx,
      limit: 1,
      alias: "__v2_page",
      target: orders.select(["id", "rows", "maximum"]),
      orderBy: [
        { field: "rows", direction: "DESC" },
        { field: "maximum", direction: "ASC" },
      ],
    } as const;
    const fetchMixed = (after: string | null) =>
      orders.fetchCursorPage({ ...mixed, after });
    let after: string | null = null;
    for (const expected of [
      { id: 10, rows: 2, maximum: 3.5 },
      { id: 11, rows: 2, maximum: 4 },
    ]) {
      statements.length = 0;
      const result: Awaited<ReturnType<typeof fetchMixed>> =
        await fetchMixed(after);
      assert.deepEqual(result.items, [expected]);
      assert.equal(statements.length, 1);
      assert.equal(statements[0].match(/MAX\(/g)?.length, 1);
      assert.equal(statements[0].match(/COUNT\(/g)?.length, 1);
      assert.ok(result.nextCursor);
      after = result.nextCursor;
    }
    await assert.rejects(
      orders.fetchCursorPage({
        ...options,
        target: ["id"],
        after: first.nextCursor,
        orderBy: [{ column: "maximum", direction: "DESC" }, { column: "id" }],
      }),
      TypeError,
    );
    for (const scopes of [false, { disable: ["visible"] }] as const) {
      const unscoped = await orders.fetch({
        ctx,
        scopes,
        target: ["maximum"],
        where: ({ field }) => qe.eq(field("id"), qe.value(10)),
      });
      assert.deepEqual(unscoped, [{ maximum: 100 }]);
    }
    // Qualify parents through a JOIN while aggregating and loading all their visible children.
    const joined = {
      ctx,
      limit: 1,
      orderBy: [{ field: "rows", direction: "DESC" }],
      target: orders.select([
        "id",
        "maximum",
        "rows",
        { name: "items", tableAlias: "i", fields: () => ["id"] },
      ]),
      where: qe.lt(qe.field("i", "id"), qe.value(24)),
    } as const;
    statements.length = 0;
    const a = await orders.fetchCursorPage(joined);
    assert.equal(statements.join(" ").match(/COUNT\(/g)?.length, 1);
    assert.equal(statements[0].match(/MAX\(/g)?.length, 1);
    assert.ok(statements.slice(1).every((sql) => !sql.includes("MAX(")));
    assert.deepEqual(a.items, [
      { id: 11, maximum: 4, rows: 2, items: [{ id: 22 }, { id: 24 }] },
    ]);
    assert.ok(a.nextCursor);
    statements.length = 0;
    const b = await orders.fetchCursorPage({ ...joined, after: a.nextCursor });
    assert.equal(statements.join(" ").match(/COUNT\(/g)?.length, 1);
    assert.deepEqual(b.items, [
      { id: 10, maximum: 3.5, rows: 2, items: [{ id: 20 }, { id: 21 }] },
    ]);
    assert.equal(b.nextCursor, null);
    // Arbitrary window fields use the full joined hydration path.
    statements.length = 0;
    const windowed = await orders.fetchCursorPage({
      ...joined,
      after: a.nextCursor,
      target: orders.select([...joined.target, "joinedRows"]),
    });
    assert.equal(statements[0].match(/MAX\(/g)?.length, 1);
    assert.ok(statements.slice(1).every((sql) => !sql.includes("MAX(")));
    assert.deepEqual(windowed.items, [{ ...b.items[0], joinedRows: 4 }]);
    assert.equal(statements.join(" ").match(/COUNT\(\*\) FROM/g)?.length, 1);
    const app = createKataori({
      entities: { Order, Item },
      client,
    }).entityQuery("orders", {
      entity: "Order",
      query: () => ({
        where: ({ field }) => qe.eq(field("id"), qe.value(10)),
      }),
    });
    const graph = await graphql({
      schema: app.build().schema,
      source: "{ orders { maximum rows } }",
      contextValue: ctx,
    });
    assert.equal(graph.errors, undefined);
    assert.deepEqual(JSON.parse(JSON.stringify(graph.data)), {
      orders: [{ maximum: 3.5, rows: 2 }],
    });
    // The driver returns DECIMAL as text. Adjacent amounts can decode to the same JS number.
    await client.rawCommand(
      "UPDATE items SET amount = CASE WHEN order_id = 10 THEN 1.000000000000000001 WHEN order_id = 11 THEN 1.000000000000000002 ELSE NULL END",
    );
    const exact = {
      ...options,
      where: qe.lt(qe.field("t0", "id"), qe.value(12)),
      target: orders.select(["id"]),
    };
    const higher = await orders.fetchCursorPage(exact);
    assert.deepEqual(higher.items, [{ id: 11 }]);
    assert.ok(higher.nextCursor);
    const lower = await orders.fetchCursorPage({
      ...exact,
      after: higher.nextCursor,
    });
    assert.deepEqual(lower.items, [{ id: 10 }]);
    assert.equal(lower.nextCursor, null);
    const decimalSort = {
      ...indexed,
      target: exact.target,
      where: exact.where,
    };
    const exactPage = await orders.fetchCursorPage(decimalSort);
    assert.deepEqual(
      exactPage,
      await orders.fetchCursorPage({
        ...decimalSort,
        aggregatePageStrategy: aggregatePageStrategy.standard,
      }),
    );
    assert.deepEqual(
      await orders.fetchCursorPage({
        ...decimalSort,
        after: exactPage.nextCursor,
      }),
      await orders.fetchCursorPage({
        ...decimalSort,
        after: exactPage.nextCursor,
        aggregatePageStrategy: aggregatePageStrategy.standard,
      }),
    );
    if (dialect === "mysql") {
      // ENUM index order follows the declaration, but MAX compares labels.
      // The winning 'z' is outside the first 512 entries in descending index order.
      await client.rawCommand(
        "INSERT INTO enum_items VALUES (1,10,'z'),(2,11,'c'),(3,12,'b')," +
          Array.from({ length: 512 }, (_, i) => `(${i + 4},13,'a')`).join(","),
      );
      const Grade = new EntityBuilder("Grade", "enum_items", "id")
        .addColumn("id", gql.type("Int"), Number)
        .build();
      const GradedOrder = new EntityBuilder("GradedOrder", "orders", "id")
        .addColumn("id", gql.type("Int"), Number)
        .addEntityField("grades", Grade, {
          array: true,
          condition: (o, g) =>
            qe.eq(qe.field(g, "order_id"), qe.field(o, "id")),
        })
        .addAggregateField(
          "highest",
          gql.type("String"),
          { op: "max", relation: "grades", column: "grade" },
          String,
        )
        .build();
      const graded = createQueryRunner(
        { GradedOrder, Grade },
        { client },
      )("GradedOrder");
      const request = {
        target: ["id", "highest"],
        orderBy: [{ field: "highest", direction: "DESC" }],
        limit: 1,
      } as const;
      const standard = await graded.fetchCursorPage(request);
      assert.deepEqual(standard.items, [{ id: 10, highest: "z" }]);
      assert.deepEqual(
        await graded.fetchCursorPage({
          ...request,
          aggregatePageStrategy: aggregatePageStrategy.childIndex,
        }),
        standard,
      );
    }
    // Split a tie at the probe limit. Hundreds of expensive lines from one parent
    // cannot displace eligible parents or erase a later, cheaper page.
    await client.rawCommand(
      "INSERT INTO items VALUES " +
        Array.from({ length: 513 }, (_, i) => `(${1000 + i},10,100)`).join(","),
    );
    const { page: filteredTie } = await compareFiltered(null, ctx);
    assert.ok(filteredTie.nextCursor);
    await compareFiltered(filteredTie.nextCursor, ctx);
    const tiePage = await orders.fetchCursorPage(indexed);
    assert.deepEqual(tiePage, await orders.fetchCursorPage(byMaximum));
    assert.ok(tiePage.nextCursor);
    assert.deepEqual(
      await orders.fetchCursorPage({ ...indexed, after: tiePage.nextCursor }),
      await orders.fetchCursorPage({ ...byMaximum, after: tiePage.nextCursor }),
    );
    for (const request of [
      { ...indexed, where: qe.raw("1=1") },
      {
        ...indexed,
        orderBy: [{ field: "maximum", direction: "ASC" }] as const,
      },
      { ...indexed, orderBy: [{ field: "rows", direction: "DESC" }] as const },
    ]) {
      statements.length = 0;
      const result = await orders.fetchCursorPage(request);
      assert.ok(!statements[0].includes("__kataori_probe"));
      assert.deepEqual(
        result,
        await orders.fetchCursorPage({
          ...request,
          aggregatePageStrategy: aggregatePageStrategy.standard,
        }),
      );
    }
    await assert.rejects(
      orders.fetchCursorPage({
        ...indexed,
        aggregatePageStrategy: "unknown" as never,
      }),
      /Invalid aggregatePageStrategy/,
    );
  } finally {
    await client.rollback();
  }
}
