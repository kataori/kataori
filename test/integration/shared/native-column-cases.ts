import assert from "node:assert/strict";
import type { DBClient } from "@kataori/db";
import { column, table } from "@kataori/db/schema";
import { createTestFactory } from "@kataori/db/testing";
import {
  createKataori,
  createQueryRunner,
  entityFromTable,
} from "@kataori/entity";
import { generateMigration, type MigrationPlan } from "@kataori/migration";
import { graphql } from "graphql";
import { schemaDifferences } from "../../../packages/migration/src/exec/drift.js";

export async function verifyNativeColumns(client: DBClient) {
  const dialect = client.dialect;
  const status = column.enum("OrderState", ["Started", "It's done"]);
  const makeTable = (state: typeof status | ReturnType<typeof column.enum>) =>
    table(
      "sample_status",
      {
        id: column.integer(),
        state: state.default("Started"),
      },
      { primaryKey: ["id"] },
    );
  const records = makeTable(status);
  const details = table(
    "details",
    {
      id: column.integer(),
      state: status,
      states: column.array(status),
      payload: column.jsonb(),
      tags: column.array(column.text()),
      prices: column.array(column.decimal(38, 6)),
      instant: column.timestamptz().default("2026-01-02T12:00:00.123456+09:00"),
    },
    { primaryKey: ["id"] },
  );
  const tables = dialect === "mysql" ? [records] : [records, details];
  async function apply(plan: MigrationPlan) {
    await client.withTransaction(async (tx) => {
      for (const statement of plan.statements) await tx.rawCommand(statement);
    });
    assert.deepEqual(await schemaDifferences(client, plan.snapshot), []);
  }
  const initial = generateMigration({ dialect, tables });
  await apply(initial);
  const factory = createTestFactory(records);
  await factory.insert(client, { id: 1, state: "It's done" });
  const Product = entityFromTable("Product", records, ["state"]).build();
  const products = createQueryRunner({ Product }, { client })("Product");
  assert.deepEqual(await products.fetch({ target: ["state"] }), [
    { state: "It's done" },
  ]);
  if (dialect === "postgres") {
    const fields = ["payload", "states", "tags", "prices", "instant"] as const;
    const Detail = entityFromTable("Detail", details, fields).build();
    const app = createKataori({ entities: { Detail }, client });
    app.entityQuery("details", { entity: "Detail" });
    const values = {
      id: 1,
      state: "Started" as const,
      states: ["It's done" as const],
      payload: { list: [true, null, "one"] },
      tags: ["a,b", 'a"b', "back\\slash", "NULL", ""],
      prices: ["12345678901234567890.123456"],
    };
    await createTestFactory(details).insert(client, values);
    const row = await app.run({}, () =>
      app.runner("Detail").fetchOneOrThrow({ target: fields }),
    );
    assert.deepEqual(row, {
      states: values.states,
      payload: values.payload,
      tags: values.tags,
      prices: values.prices,
      instant: row.instant,
    });
    assert.match(row.instant, /\.123456/);
    const schema = app.build().schema;
    const response = await graphql({
      schema,
      source: "{ details { payload tags states } }",
      contextValue: {},
    });
    assert.equal(response.errors, undefined);
    assert.deepEqual(JSON.parse(JSON.stringify(response.data)), {
      details: [
        { payload: values.payload, tags: values.tags, states: values.states },
      ],
    });
  }
  const expanded = column.enum("OrderState", [
    "Started",
    "Reviewed",
    "It's done",
  ]);
  const next = generateMigration({
    dialect,
    previous: initial.snapshot,
    tables: [
      makeTable(expanded),
      ...(dialect === "postgres"
        ? [
            table(
              details.name,
              {
                ...details.columns,
                state: expanded,
                states: column.array(expanded),
              },
              { primaryKey: ["id"] },
            ),
          ]
        : []),
    ],
  });
  await apply(next);
  await client.rawCommand("UPDATE sample_status SET state='Reviewed'");
  assert.equal(
    (await client.rawQuery("SELECT state FROM sample_status"))[0].state,
    "Reviewed",
  );
  if (dialect === "postgres")
    await client.rawCommand(
      "ALTER TYPE \"OrderState\" RENAME VALUE 'Reviewed' TO 'REVIEWED'",
    );
  else
    await client.rawCommand(
      "ALTER TABLE sample_status MODIFY state ENUM('Started','REVIEWED','It''s done') NOT NULL DEFAULT 'Started'",
    );
  assert.ok(
    (await schemaDifferences(client, next.snapshot)).some(
      (line) => line.includes("REVIEWED") && line.includes("Reviewed"),
    ),
  );
  await apply(
    generateMigration({ dialect, tables: [], previous: next.snapshot }),
  );
}
