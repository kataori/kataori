import assert from "node:assert/strict";
import type { DBClient } from "@kataori/db";
import { QExpr as qe } from "@kataori/db";
import { graphql } from "graphql";
import {
  createKataori,
  EntityBuilder,
  gql,
} from "../../../packages/entity/src/index.js";

export async function verifyV2AsyncContext(client: DBClient) {
  await client.rawCommand(
    "CREATE TABLE async_users (tenant INT, id INT, name TEXT, PRIMARY KEY (tenant,id))",
  );
  await client.rawCommand(
    "INSERT INTO async_users VALUES (1,1,'Alice'),(2,1,'Bob')",
  );
  const User = new EntityBuilder("User", "async_users", ["tenant", "id"])
    .scope("tenant", ({ ctx, field }) =>
      qe.eq(field("tenant"), qe.value((ctx as { tenant: number }).tenant)),
    )
    .addColumn("id", gql.type("Int"), Number)
    .addColumn("name", gql.type("String"), String)
    .build();
  const context = (raw: unknown) => {
    if (
      !raw ||
      typeof raw !== "object" ||
      !("tenant" in raw) ||
      typeof raw.tenant !== "number"
    )
      throw new Error("tenant required");
    return { tenant: raw.tenant };
  };
  const app = createKataori({ entities: { User }, client, context });
  const read = () =>
    app.runner("User").fetchOneOrThrow({ target: ["id", "name"] });
  async function rename(name: string) {
    await app.db
      .command`UPDATE async_users SET name = ${name} WHERE tenant = ${app.getContext().tenant} AND id = ${1}`;
    return read();
  }
  const rollback = new Error("rollback");
  await app.run({ tenant: 1 }, async () => {
    assert.equal((await read()).name, "Alice");
    await assert.rejects(
      app.transaction(async () => {
        assert.equal((await rename("O'Reilly")).name, "O'Reilly");
        await app.db
          .command`INSERT INTO async_users VALUES (${1},${2},${"Extra"})`;
        assert.equal(await app.runner("User").count({}), 2);
        // An explicit base client reads outside the current transaction.
        assert.equal(await app.runner.withClient(client)("User").count({}), 1);
        assert.equal(
          (
            await app.runner
              .withClient(async () => client)("User")
              .fetchOneOrThrow({ target: ["name"] })
          ).name,
          "Alice",
        );
        assert.equal(await app.getClient(client), client);
        throw rollback;
      }),
      (error) => error === rollback,
    );
    assert.equal(await app.runner("User").count({}), 1);
    assert.equal((await read()).name, "Alice");
    let factoryCalls = 0;
    await app.transaction(
      async () => {
        await rename("Committed");
        await assert.rejects(
          app.transaction(async () => {}, { client }),
          /Nested transactions/,
        );
        await assert.rejects(
          app.run({ tenant: 2 }, () => app.transaction(async () => {})),
          /Nested transactions/,
        );
      },
      {
        client: async () => {
          factoryCalls++;
          return client;
        },
      },
    );
    assert.equal(factoryCalls, 1);
    assert.equal((await read()).name, "Committed");
  });

  const parallel = await Promise.all(
    [1, 2].map((tenant) =>
      app.run({ tenant }, () =>
        app.transaction(async () => {
          await Promise.resolve();
          assert.equal(app.getContext().tenant, tenant);
          return rename(`Tenant ${tenant}`);
        }),
      ),
    ),
  );
  assert.deepEqual(
    parallel.map((row) => row.name),
    ["Tenant 1", "Tenant 2"],
  );

  app.entityQueryOne("user", { entity: "User" }).mutation("rename", {
    type: gql.type("String"),
    args: { name: gql.type("String"), fail: gql.type("Boolean") },
    guards: [() => app.runner("User").exists({})],
    resolve: ({ args }) =>
      app.transaction(async () => {
        const result = await rename(args.name);
        if (args.fail) throw rollback;
        return result.name;
      }),
  });
  const schema = app.build().schema;
  const allowed = await graphql({
    schema,
    contextValue: { tenant: 1 },
    source: 'mutation{rename(name:"GraphQL",fail:false)}',
  });
  assert.equal(allowed.errors, undefined);
  assert.equal(allowed.data?.rename, "GraphQL");
  const failed = await graphql({
    schema,
    contextValue: { tenant: 1 },
    source: 'mutation{rename(name:"Rejected",fail:true)}',
  });
  assert.equal(failed.errors?.[0].message, "rollback");
  const after = await app.run({ tenant: 1 }, () =>
    graphql({ schema, source: "{user{name}}" }),
  );
  assert.equal(after.errors, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(after.data)), {
    user: { name: "GraphQL" },
  });
  assert.throws(() => app.getContext(), /No execution context/);
}
