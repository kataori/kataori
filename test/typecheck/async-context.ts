import type { SQLExecutor } from "@kataori/db";
import {
  type AppTransactionOptions,
  createKataori,
  createQueryRunner,
  EntityBuilder,
  gql,
} from "../../packages/entity/src/index.js";

export async function asyncContextTypes(client: SQLExecutor) {
  const User = new EntityBuilder("User", "users", "id")
    .addColumn("id", gql.type("Int"), Number)
    .build();
  const context = (_raw: unknown) => ({ tenant: 1 });
  const app = createKataori({ entities: { User }, client, context });
  const options: AppTransactionOptions = {
    client: async () => client,
    connection: "discard",
  };
  const result: number = await app.run({ tenant: 1 }, () =>
    app.transaction(async (tx) => {
      const tenant: number = app.getContext().tenant;
      const rows = await app.runner("User").fetch({ target: ["id"] });
      const id: number = rows[0].id;
      const one = await app.runner("User").fetchOne({ target: ["id"] });
      const optional: number | undefined = one?.id;
      await app.runner("User").fetchOneOrThrow({ target: ["id"] });
      await app.runner("User").count({});
      await app.runner("User").exists({});
      await app.runner.withClient(client)("User").count({});
      const rawRows = await app.db.query`SELECT ${tenant}`;
      const command = await app.db.command`UPDATE users SET id = ${id}`;
      const affected: number = command.affectedRows;
      rawRows.map((row) => row.id);
      // @ts-expect-error query results are rows, not a command result
      rawRows.affectedRows;
      // @ts-expect-error command results are not an array of rows
      command.map(() => 1);
      // @ts-expect-error transaction lifecycle is owned by app.transaction
      tx.commit();
      // @ts-expect-error ALS does not weaken the ctx type
      app.runner("User").exists({ ctx: { tenant: "x" } });
      // @ts-expect-error context's fields remain precise
      app.getContext().missing;
      // @ts-expect-error selected entity fields remain precise
      rows[0].missing;
      void [optional, affected];
      return id;
    }, options),
  );
  void result;
  // @ts-expect-error run requires the app context shape
  app.run({ tenant: "x" }, () => 1);
  // @ts-expect-error context is not optional at the run boundary
  app.run(undefined, () => 1);
  // @ts-expect-error standalone runner still requires ctx
  createQueryRunner({ User }, { context })("User").count({});
  app.query("count", {
    type: gql.type("Int"),
    resolve: ({ runner }) => runner("User").count({}),
  });
}
