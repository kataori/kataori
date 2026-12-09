import assert from "node:assert/strict";
import { type DBClient, qe } from "@kataori/db";
import {
  aggregatePageStrategy,
  createQueryRunner,
  EntityBuilder,
  gql,
} from "../../../packages/entity/src/index.js";

export async function verifyTenantAggregatePages(client: DBClient) {
  for (const sql of [
    "CREATE TABLE tenant_orders (tenant INT, id INT, label VARCHAR(8), PRIMARY KEY (tenant,id))",
    "CREATE TABLE tenant_lines (tenant INT, id INT, order_id INT, amount INT, PRIMARY KEY (tenant,id))",
    "INSERT INTO tenant_orders VALUES (1,1,'A1'),(1,2,'A2'),(1,3,'A3'),(2,1,'B1'),(2,2,'B2'),(2,3,'B3')",
    "INSERT INTO tenant_lines VALUES (1,1,1,50),(1,2,1,40),(1,3,2,50),(1,4,3,20),(1,5,3,10),(1,6,3,5),(2,1,1,60),(2,2,2,10),(2,3,2,9),(2,4,3,70)",
  ])
    await client.rawCommand(sql);
  const Line = new EntityBuilder("Line", "tenant_lines", ["tenant", "id"])
    .scope("tenant", Number, ({ ctx, field }) =>
      qe.eq(field("tenant"), qe.value(ctx)),
    )
    .addColumn("id", gql.type("Int"), Number)
    .build();
  const Order = new EntityBuilder("Order", "tenant_orders", ["tenant", "id"])
    .scope("tenant", Number, ({ ctx, field }) =>
      qe.eq(field("tenant"), qe.value(ctx)),
    )
    .addColumn("label", gql.type("String"), String)
    .addEntityField("lines", Line, {
      array: true,
      condition: (o, l) => qe.eq(qe.field(o, "id"), qe.field(l, "order_id")),
    })
    .addAggregateField(
      "maximum",
      gql.type("Int"),
      { relation: "lines", op: "max", column: "amount" },
      Number,
    )
    .addAggregateField(
      "lineCount",
      gql.type("Int"),
      { relation: "lines", op: "count" },
      Number,
    )
    .build();
  const orders = createQueryRunner({ Order, Line }, { client })("Order");
  const read = (ctx: number, after?: string | null) =>
    orders.fetchCursorPage({
      aggregatePageStrategy: aggregatePageStrategy.childIndex,
      ctx,
      after,
      limit: 1,
      target: ["label", "maximum", "lineCount"],
      orderBy: [{ field: "maximum", direction: "DESC" }],
    });
  const expected = [
    [
      { label: "A2", maximum: 50, lineCount: 1 },
      { label: "A1", maximum: 50, lineCount: 2 },
      { label: "A3", maximum: 20, lineCount: 3 },
    ],
    [
      { label: "B3", maximum: 70, lineCount: 1 },
      { label: "B1", maximum: 60, lineCount: 1 },
      { label: "B2", maximum: 10, lineCount: 2 },
    ],
  ];
  const firstCursors = await Promise.all(
    expected.map(async (rows, index) => {
      let after: string | null = null;
      let first: string | null = null;
      for (const [i, row] of rows.entries()) {
        const page: Awaited<ReturnType<typeof read>> = await read(
          index + 1,
          after,
        );
        assert.deepEqual(page.items, [row]);
        assert.equal(page.hasNextPage, i < rows.length - 1);
        assert.equal(page.nextCursor === null, i === rows.length - 1);
        after = page.nextCursor;
        if (i === 0) first = after;
      }
      return first;
    }),
  );
  assert.ok(firstCursors[0]);
  // The cursor supplies a sort boundary. Authorization still comes from this request.
  assert.deepEqual(await read(2, firstCursors[0]), {
    items: [expected[1][2]],
    hasNextPage: false,
    nextCursor: null,
  });
  assert.deepEqual(await read(3, firstCursors[0]), {
    items: [],
    hasNextPage: false,
    nextCursor: null,
  });
}
