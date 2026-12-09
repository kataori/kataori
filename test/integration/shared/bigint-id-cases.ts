import assert from "node:assert/strict";
import type { DBClient } from "@kataori/db";
import { column, table } from "@kataori/db/schema";
import { createKataori, entityFromTable, gql } from "@kataori/entity";
import { generateMigration } from "@kataori/migration";
import { graphql } from "graphql";

export async function verifyBigintIds(client: DBClient) {
  const orders = table(
    "bigint_orders",
    { id: column.bigint(), label: column.text() },
    { primaryKey: ["id"] },
  );
  for (const sql of generateMigration({
    tables: [orders],
    dialect: client.dialect,
  }).statements)
    await client.rawCommand(sql);
  const OrderID = gql.bigintId("Order", "ord");
  const Order = entityFromTable("Order", orders, ["id", "label"])
    .globalId("id", OrderID)
    .write({ create: (data: { id: string; label: string }) => data })
    .defaultSelection(["id", "label"])
    .build();
  const { schema } = createKataori({
    entities: { Order },
    types: [OrderID],
    client,
  })
    .mutation("createOrder", {
      args: { id: gql.type(OrderID), label: gql.type("String") },
      type: gql.type(OrderID),
      resolve: async ({ params, runner }) => {
        await runner("Order").create({ data: params });
        return params.id;
      },
    })
    .query("order", {
      args: { id: gql.type(OrderID) },
      type: gql.type("Order", false, true),
      resolve: ({ params, runner }) => runner("Order").findById(params.id),
    })
    .build();
  const ids = ["9007199254740992", "9007199254740993"];
  for (const [index, id] of ids.entries()) {
    const result = await graphql({
      schema,
      source:
        "mutation($id: OrderID!, $label: String!) { createOrder(id: $id, label: $label) }",
      variableValues: { id: "ord_" + id, label: "order " + index },
      contextValue: {},
    });
    assert.equal(result.errors, undefined);
    assert.equal(result.data?.createOrder, "ord_" + id);
  }
  const rows = await client.rawQuery(
    "SELECT id FROM bigint_orders ORDER BY id",
  );
  assert.deepEqual(
    rows.map((row) => orders.columns.id.parse(row.id)),
    ids,
  );
  for (const [index, id] of ids.entries()) {
    const result = await graphql({
      schema,
      source: `{ order(id: "ord_${id}") { id label } }`,
      contextValue: {},
    });
    assert.equal(result.errors, undefined);
    assert.deepEqual(
      { ...(result.data?.order as object) },
      { id: "ord_" + id, label: "order " + index },
    );
  }
}
