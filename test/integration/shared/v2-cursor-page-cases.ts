import assert from "node:assert/strict";
import { type DBClient, qe } from "@kataori/db";
import {
  createQueryRunner,
  EntityBuilder,
  gql,
} from "../../../packages/entity/src/index.js";

export async function verifyV2CursorPages(client: DBClient) {
  await client.rawCommand(
    "CREATE TABLE cursor_entries (bucket VARCHAR(32), seq BIGINT, label VARCHAR(40), tenant INT, visible INT, PRIMARY KEY (bucket, seq))",
  );
  await client.rawCommand(`INSERT INTO cursor_entries VALUES
    ('A',9007199254740992,'first',1,1), ('A',9007199254740993,'boundary',1,1),
    ('A',9007199254740994,'next',1,1), ('B',1,'last',1,1),
    ('A',9007199254740995,'another tenant',2,1), ('A',9007199254740996,'hidden',1,0)`);
  const Entry = new EntityBuilder("Entry", "cursor_entries", ["bucket", "seq"])
    .addColumn("label", gql.type("String"), String)
    .addField(
      "position",
      gql.type("Int"),
      [qe.raw("ROW_NUMBER() OVER (ORDER BY bucket, seq)")],
      ([rank]) => Number(rank),
    )
    .scope("tenant", Number, ({ ctx, field }) =>
      qe.eq(field("tenant"), qe.value(ctx)),
    )
    .build();
  const entries = createQueryRunner({ Entry }, { client })("Entry");
  const args = {
    target: entries.select(["label"]),
    limit: 2,
    ctx: 1,
    alias: "entry",
    where: qe.eq(qe.field("entry", "visible"), qe.value(1)),
  };
  const first = await entries.fetchCursorPage(args);
  assert.deepEqual(first.items, [{ label: "first" }, { label: "boundary" }]);
  assert.equal(first.hasNextPage, true);
  assert.ok(first.nextCursor);

  await client.rawCommand("DELETE FROM cursor_entries WHERE label='boundary'");
  await client.rawCommand(
    "INSERT INTO cursor_entries VALUES ('A',1,'inserted before',1,1),('A',9007199254740997,'inserted after',1,1)",
  );
  const second = await entries.fetchCursorPage({
    ...args,
    after: first.nextCursor,
  });
  assert.deepEqual(second.items, [
    { label: "next" },
    { label: "inserted after" },
  ]);
  assert.ok(second.nextCursor);
  const last = await entries.fetchCursorPage({
    ...args,
    after: second.nextCursor,
  });
  assert.deepEqual(last, {
    items: [{ label: "last" }],
    hasNextPage: false,
    nextCursor: null,
  });
  // Window fields see the same qualifying rows regardless of where the page starts.
  const ranked = await entries.fetchCursorPage({
    ...args,
    target: ["label", "position"],
    after: first.nextCursor,
  });
  assert.deepEqual(ranked.items, [
    { label: "next", position: 3 },
    { label: "inserted after", position: 4 },
  ]);
  await client.rawCommand(
    "ALTER TABLE cursor_entries ADD COLUMN created_at TIMESTAMP(6) NULL",
  );
  await client.rawCommand(
    "UPDATE cursor_entries SET created_at='2026-01-01 00:00:00.123456' WHERE label IN ('next','inserted before')",
  );
  await client.rawCommand(
    "UPDATE cursor_entries SET created_at='2026-01-01 00:00:00.123457' WHERE label='last'",
  );
  for (const direction of ["ASC", "DESC"] as const) {
    const orderBy = [
      { column: "created_at", direction },
      { column: "seq", direction: "ASC" as const },
    ];
    const expected = await client.rawQuery(
      "SELECT label FROM cursor_entries WHERE tenant=1 AND visible=1 ORDER BY created_at " +
        direction +
        ",seq ASC,bucket ASC",
    );
    let after: string | null = null;
    const labels: string[] = [];
    do {
      const page: typeof first = await entries.fetchCursorPage({
        ...args,
        orderBy,
        limit: 1,
        after,
      });
      labels.push(...page.items.map((row) => row.label));
      assert.ok(labels.length <= expected.length);
      if (page.nextCursor)
        await assert.rejects(
          entries.fetchCursorPage({
            ...args,
            orderBy: [{ column: "seq" }],
            after: page.nextCursor,
          }),
          /Invalid page cursor/,
        );
      after = page.nextCursor;
    } while (after);
    assert.deepEqual(
      labels,
      expected.map((row) => row.label),
    );
  }
  const newest = await entries.fetchCursorPage({
    ...args,
    direction: "DESC",
    limit: 1,
  });
  assert.deepEqual(newest.items, [{ label: "last" }]);
  assert.ok(newest.nextCursor);
  const older = await entries.fetchCursorPage({
    ...args,
    direction: "DESC",
    after: newest.nextCursor,
  });
  assert.deepEqual(older.items, [
    { label: "inserted after" },
    { label: "next" },
  ]);
  const otherTenant = await entries.fetchCursorPage({
    ...args,
    ctx: 2,
    after: first.nextCursor,
  });
  assert.deepEqual(otherTenant, {
    items: [{ label: "another tenant" }],
    hasNextPage: false,
    nextCursor: null,
  });
  const empty = await entries.fetchCursorPage({ ...args, ctx: 3 });
  assert.deepEqual(empty, { items: [], hasNextPage: false, nextCursor: null });
}
