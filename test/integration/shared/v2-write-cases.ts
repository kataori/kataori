import assert from "node:assert/strict";
import type { DBClient } from "@kataori/db";
import { QExpr as qe } from "@kataori/db";
import {
  createKataori,
  EntityBuilder,
  EntityNotFoundError,
  gql,
} from "../../../packages/entity/src/index.js";

export async function verifyV2Writes(client: DBClient) {
  await verifyRequiredBounds(client);
  await client.rawCommand(
    "CREATE TABLE write_users (tenant INT, id INT, name TEXT, amount DECIMAL(38,18), deleted_at TIMESTAMP NULL, PRIMARY KEY (tenant,id))",
  );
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
  const User = new EntityBuilder("User", "write_users", ["tenant", "id"])
    .scope("tenant", context, ({ ctx, field }) =>
      qe.eq(field("tenant"), qe.value(ctx.tenant)),
    )
    .softDelete()
    .write(context, {
      create: (data: { id: number; name: string; amount: string }, { ctx }) => {
        if (!data.name.trim()) throw new Error("name required");
        return {
          tenant: ctx.tenant,
          id: data.id,
          name: data.name,
          amount: data.amount,
        };
      },
      update: (data: { name?: string; deletedAt?: Date | null }) => ({
        ...(data.name === undefined ? {} : { name: data.name }),
        ...(data.deletedAt === undefined ? {} : { deleted_at: data.deletedAt }),
      }),
    })
    .addColumn("id", gql.type("Int"), Number)
    .addColumn("name", gql.type("String"), String)
    .addColumn("amount", gql.type("String"), String)
    .build();
  const app = createKataori({ entities: { User }, client, context });
  const amount = "9007199254740993.123456789012345678";
  const where = ({
    field,
  }: {
    field: (name: string) => ReturnType<typeof qe.field>;
  }) => qe.eq(field("id"), qe.value(1));
  const read = () =>
    app.runner("User").fetchOneOrThrow({
      target: ["name", "amount"],
      where,
    });
  for (const tenant of [1, 2])
    await app.run({ tenant }, async () => {
      const result = await app.runner("User").create({
        data: { id: 1, name: `Tenant ${tenant}`, amount },
      });
      assert.equal(result.affectedRows, 1);
      assert.equal((await read()).amount, amount);
    });
  await app.run({ tenant: 1 }, async () => {
    const injection = "O'Reilly'); DROP TABLE write_users; --";
    assert.equal(
      (
        await app.runner("User").update({
          data: { tenant: 1, id: 1, name: injection },
        })
      ).affectedRows,
      1,
    );
    assert.equal((await read()).name, injection);
    assert.equal(
      (
        await app.runner("User").update({
          data: { tenant: 2, id: 1, name: "Wrong tenant" },
        })
      ).affectedRows,
      0,
    );
    const rollback = new Error("rollback");
    await assert.rejects(
      app.transaction(async () => {
        await app.runner("User").create({
          data: { id: 2, name: "Rollback", amount },
        });
        await app.runner("User").update({
          data: { tenant: 1, id: 1, name: "Rollback" },
        });
        assert.equal((await read()).name, "Rollback");
        assert.equal(await app.runner.withClient(client)("User").count({}), 1);
        throw rollback;
      }),
      (error) => error === rollback,
    );
    assert.equal(await app.runner("User").count({}), 1);
    assert.equal((await read()).name, injection);
    await app.transaction(async () => {
      await app.runner("User").create({
        data: { id: 2, name: "Commit", amount },
      });
      await app.runner("User").updateWhere({
        data: { name: "Commit" },
        where,
      });
    });
    assert.equal(await app.runner("User").count({}), 2);
    assert.equal((await read()).name, "Commit");
    await assert.rejects(
      app.transaction(async () => {
        const bulk = await app.runner("User").updateWhere({
          data: { name: "Bulk update" },
          where: qe.raw("1=1"),
        });
        assert.equal(bulk.affectedRows, 2);
        throw rollback;
      }),
      (error) => error === rollback,
    );
    assert.equal((await read()).name, "Commit");
    // Entity scopes apply to the old row: setting deleted_at is the soft-delete operation.
    await app.runner("User").update({
      data: { tenant: 1, id: 1, deletedAt: new Date("2024-01-01T00:00:00Z") },
    });
    assert.equal(await app.runner("User").exists({ where }), false);
    assert.equal(
      (
        await app.runner("User").update({
          data: { tenant: 1, id: 1, name: "Hidden" },
        })
      ).affectedRows,
      0,
    );
    assert.equal(
      (
        await app.runner("User").update({
          data: { tenant: 1, id: 1, deletedAt: null },
          scopes: { disable: ["softDelete"] },
        })
      ).affectedRows,
      1,
    );
    assert.equal((await read()).name, "Commit");
    assert.equal(
      (
        await app.runner("User").updateWhere({
          data: { name: "Missing" },
          where: ({ field }) => qe.eq(field("id"), qe.value(999)),
        })
      ).affectedRows,
      0,
    );
    await assert.rejects(
      app.transaction(async () => {
        await app.runner("User").updateWhere({
          data: { name: "Must rollback" },
          where,
        });
        await app.runner("User").create({
          data: { id: 1, name: "Duplicate", amount },
        });
      }),
    );
    assert.equal((await read()).name, "Commit");
    const data = { tenant: 1, id: 1, name: "Returned" };
    assert.deepEqual(
      await app.runner("User").update({ data, returning: ["name", "amount"] }),
      { name: "Returned", amount },
    );
    // A no-op is still a successful checked update on both drivers.
    await app.runner("User").updateOrThrow({ data });
    assert.deepEqual(
      await app.runner("User").updateOrThrow({ data, returning: ["name"] }),
      { name: "Returned" },
    );
    assert.equal(
      await app
        .runner("User")
        .update({ data: { ...data, id: 999 }, returning: ["name"] }),
      null,
    );
    assert.equal(
      await app
        .runner("User")
        .update({ data: { ...data, tenant: 2 }, returning: ["name"] }),
      null,
    );
    await assert.rejects(
      app.runner("User").updateOrThrow({ data: { ...data, id: 999 } }),
      EntityNotFoundError,
    );
    await assert.rejects(
      app
        .runner("User")
        .updateOrThrow({ data: { ...data, tenant: 2 }, returning: ["name"] }),
      EntityNotFoundError,
    );
    await assert.rejects(
      app.runner("User").update({
        data: { tenant: 1, id: 1, deletedAt: new Date() },
        returning: ["name"],
      }),
      EntityNotFoundError,
    );
    assert.equal((await read()).name, "Returned"); // post-update invisibility rolls back
    await app
      .runner("User")
      .updateOrThrow({ data: { tenant: 1, id: 1, deletedAt: new Date() } });
    assert.equal(await app.runner("User").exists({ where }), false);
    assert.deepEqual(
      await app.runner("User").updateOrThrow({
        data: { tenant: 1, id: 1, deletedAt: null },
        returning: ["name"],
        scopes: { disable: ["softDelete"] },
      }),
      { name: "Returned" },
    );
    await assert.rejects(
      app.transaction(async () => {
        assert.deepEqual(
          await app.runner("User").updateOrThrow({
            data: { ...data, name: "Temporary" },
            returning: ["name"],
          }),
          { name: "Temporary" },
        );
        throw rollback;
      }),
      (error) => error === rollback,
    );
    assert.equal((await read()).name, "Returned");
    await assert.rejects(
      app.transaction(async () => {
        try {
          await app
            .runner("User")
            .updateOrThrow({ data: { ...data, id: 999 } });
        } catch {
          /* outer transaction must still roll back */
        }
      }),
      EntityNotFoundError,
    );
    const decodeFailure = new Error("returning decoder failed");
    const Broken = new EntityBuilder("Broken", "write_users", ["tenant", "id"])
      .addColumn("name", gql.type("String"), () => {
        throw decodeFailure;
      })
      .write({ update: (input: { name: string }) => ({ name: input.name }) })
      .build();
    const broken = createKataori({ entities: { Broken }, client });
    await assert.rejects(
      broken.run({}, () =>
        broken.runner("Broken").update({
          data: { ...data, name: "Must rollback decoding" },
          returning: ["name"],
        }),
      ),
      (error) => error === decodeFailure,
    );
    assert.equal((await read()).name, "Returned");
  });
  await app.run({ tenant: 2 }, async () => {
    assert.equal((await read()).name, "Tenant 2");
    // Explicit writes bypass the active transaction only for this operation.
    await assert.rejects(
      app.transaction(async () => {
        await app.runner
          .withClient(client)("User")
          .create({
            data: { id: 3, name: "Outside transaction", amount },
          });
        throw new Error("rollback");
      }),
      /rollback/,
    );
    assert.equal(await app.runner("User").count({}), 2);
  });
}

async function verifyRequiredBounds(client: DBClient) {
  await client.rawCommand(
    "CREATE TABLE rate_bounds (tenant INT NOT NULL, id INT NOT NULL, lo INT NOT NULL, hi INT NOT NULL, PRIMARY KEY (tenant,id))",
  );
  await client.rawCommand(
    "INSERT INTO rate_bounds VALUES (1,2,0,5),(2,1,0,1),(1,1,0,10)",
  );
  const seen: number[] = [];
  const Rate = new EntityBuilder("Rate", "rate_bounds", ["tenant", "id"])
    .scope("tenant", Number, ({ ctx, field }) =>
      qe.eq(field("tenant"), qe.value(ctx)),
    )
    .addColumn("minimum", gql.type("Int"), Number, "lo")
    .write({ update: (data: { lo: number }) => ({ lo: data.lo }) })
    .check(async (_values, { getValues }) => {
      const { lo, hi, id } = await getValues("lo", "hi", "id");
      seen.push(Number(id));
      if (lo === 9) {
        // A second connection cannot claim this row while its old hi is being checked.
        await assert.rejects(
          client.withTransaction((tx) =>
            tx.rawQuery(
              "SELECT id FROM rate_bounds WHERE tenant=1 AND id=1 FOR UPDATE NOWAIT",
            ),
          ),
          (error: { code?: string }) =>
            ["55P03", "ER_LOCK_NOWAIT", "ER_LOCK_WAIT_TIMEOUT"].includes(
              error.code ?? "",
            ),
        );
      }
      return typeof lo === "number" && typeof hi === "number" && lo <= hi;
    })
    .build();
  const app = createKataori({ entities: { Rate }, context: Number, client });
  await app.run(1, async () => {
    const rates = app.runner("Rate");
    const where = qe.raw("1=1");
    await assert.rejects(rates.updateWhere({ where, data: { lo: 7 } }), {
      extensions: { code: "BAD_USER_INPUT" },
    });
    assert.deepEqual(
      (
        await client.rawQuery("SELECT lo FROM rate_bounds ORDER BY tenant,id")
      ).map((row) => row.lo),
      [0, 0, 0],
    );
    seen.length = 0;
    assert.equal(
      (await rates.updateWhere({ where, data: { lo: 4 } })).affectedRows,
      2,
    );
    assert.deepEqual(seen, [1, 2]);
    assert.equal(
      (await rates.update({ data: { tenant: 1, id: 1, lo: 9 } })).affectedRows,
      1,
    );
    assert.equal(
      (await rates.update({ data: { tenant: 2, id: 1, lo: 9 } })).affectedRows,
      0,
    );
    assert.deepEqual(
      (
        await client.rawQuery("SELECT lo FROM rate_bounds ORDER BY tenant,id")
      ).map((row) => row.lo),
      [9, 4, 0],
    );
    // Both requests cover the same keys but list them in opposite orders.
    const results = await Promise.all(
      [
        [1, 2],
        [2, 1],
      ].map(([first, second], index) =>
        rates.updateWhere({
          where: ({ field }) =>
            qe.or(
              qe.eq(field("id"), qe.value(first)),
              qe.eq(field("id"), qe.value(second)),
            ),
          data: { lo: index + 1 },
        }),
      ),
    );
    assert.deepEqual(
      results.map((result) => result.affectedRows),
      [2, 2],
    );
    const final = await client.rawQuery(
      "SELECT lo FROM rate_bounds ORDER BY tenant,id",
    );
    assert.ok(final[0].lo === 1 || final[0].lo === 2);
    assert.deepEqual(
      final.map((row) => row.lo),
      [final[0].lo, final[0].lo, 0],
    );
  });
}
