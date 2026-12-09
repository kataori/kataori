import assert from "node:assert/strict";
import type { DBClient } from "@kataori/db";
import { QExpr as qe } from "@kataori/db";
import { graphql } from "graphql";
import {
  createKataori,
  createQueryRunner,
  EntityBuilder,
  gql,
} from "../../../packages/entity/src/index.js";

/** Run in the relation suite's disposable MySQL/PostgreSQL database. */
export async function verifyV2Inspection(client: DBClient) {
  await client.rawCommand(
    "CREATE TABLE inspect_users (tenant INT, id INT, name TEXT, deleted_at TIMESTAMP NULL, PRIMARY KEY (tenant,id))",
  );
  await client.rawCommand(
    "INSERT INTO inspect_users VALUES (1,1,'Alice',NULL),(1,2,'Bob',NULL),(1,3,'Deleted','2026-01-01 00:00:00'),(2,1,'Other',NULL)",
  );
  const context = (value: unknown) => {
    if (
      !value ||
      typeof value !== "object" ||
      !("tenant" in value) ||
      typeof value.tenant !== "number"
    )
      throw new Error("tenant required");
    return { tenant: value.tenant };
  };
  const User = new EntityBuilder("User", "inspect_users", ["tenant", "id"])
    .scope("tenant", context, ({ ctx, field }) =>
      qe.eq(field("tenant"), qe.value(ctx.tenant)),
    )
    .softDelete()
    .addColumn("name", gql.type("String"), () => {
      throw new Error("count/exists must not decode fields");
    })
    .build();
  const runner = createQueryRunner({ User }, { client, context });
  const args = { ctx: { tenant: 1 } };
  assert.equal(await runner("User").count(args), 2);
  assert.equal(
    await runner("User").count({
      ...args,
      scopes: { disable: ["softDelete"] },
    }),
    3,
  );
  assert.equal(
    await runner("User").count({ ...args, scopes: { disable: ["tenant"] } }),
    3,
  );
  assert.equal(await runner("User").count({ ...args, scopes: false }), 4);
  assert.equal(await runner("User").count({ ...args, ctx: { tenant: 2 } }), 1);
  assert.equal(
    await runner("User").count({
      ...args,
      alias: "selected",
      where: ({ field }) =>
        qe.or(qe.eq(field("id"), qe.value(1)), qe.eq(field("id"), qe.value(3))),
    }),
    1,
  );
  const missing = {
    ...args,
    where: qe.eq(qe.field("t0", "id"), qe.value(999)),
  };
  assert.equal(await runner("User").count(missing), 0);
  assert.equal(await runner("User").exists(missing), false);
  const deleted = { ...args, where: qe.eq(qe.field("t0", "id"), qe.value(3)) };
  assert.equal(await runner("User").exists(deleted), false);
  assert.equal(
    await runner("User").exists({
      ...deleted,
      scopes: { disable: ["softDelete"] },
    }),
    true,
  );
  assert.equal(await runner("User").exists(args), true);
  assert.equal(
    await runner("User").exists({
      ...args,
      where: ({ field }) => qe.eq(field("name"), qe.value("' OR 1=1 --")),
    }),
    false,
  );

  const tx = await client.transaction();
  try {
    await tx.rawCommand(
      "INSERT INTO inspect_users VALUES (1,4,'Transaction',NULL)",
    );
    assert.equal(await runner("User").withClient(tx).count(args), 3);
    assert.equal(
      await runner("User")
        .withClient(tx)
        .exists({
          ...args,
          where: ({ field }) => qe.eq(field("id"), qe.value(4)),
        }),
      true,
    );
  } finally {
    await tx.rollback();
  }
  assert.equal(await runner("User").count(args), 2);
  assert.equal(
    await runner("User").exists({
      ...args,
      where: ({ field }) => qe.eq(field("id"), qe.value(4)),
    }),
    false,
  );

  const app = createKataori({ entities: { User }, client, context })
    .query("userCount", {
      type: gql.type("Int"),
      resolve: ({ runner, ctx }) => runner("User").count({ ctx }),
    })
    .query("userExists", {
      type: gql.type("Boolean"),
      args: { id: gql.type("ID") },
      decode: ({ id }) => ({ id: Number(id) }),
      check: ({ params }) => Number.isSafeInteger(params.id),
      resolve: ({ runner, ctx, params }) =>
        runner("User").exists({
          ctx,
          where: ({ field }) => qe.eq(field("id"), qe.value(params.id)),
        }),
    });
  const result = await graphql({
    schema: app.build().schema,
    contextValue: args.ctx,
    source: '{userCount userExists(id:"3")}',
  });
  assert.equal(result.errors, undefined);
  assert.deepEqual({ ...result.data }, { userCount: 2, userExists: false });
}
