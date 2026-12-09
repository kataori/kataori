import assert from "node:assert/strict";
import { type BooleanValueExpression, type DBClient, qe } from "@kataori/db";
import { column, table, uuid } from "@kataori/db/schema";
import { createKataori, entityFromTable, gql } from "@kataori/entity";
import { createTestFactory } from "@kataori/entity/testing";
import { generateMigration } from "@kataori/migration";

export async function verifyRelationFilters(client: DBClient) {
  const nodes = table(
    "filter_nodes",
    {
      id: column.integer(),
      parent: column.integer().nullable(),
      tenant: column.integer(),
      tag: column.varchar(30).nullable(),
      deleted: column.integer().nullable(),
      code: column.uuid(),
    },
    { primaryKey: ["id"] },
  );
  for (const sql of generateMigration({
    dialect: client.dialect,
    tables: [nodes],
  }).statements)
    await client.rawCommand(sql);
  const code = uuid.v7();
  const factory = createTestFactory(nodes);
  const entries = [
    { id: 1, parent: null },
    { id: 2, parent: null },
    { id: 3, parent: 1, tag: "paid" },
    { id: 4, parent: 1, tag: "paid" },
    { id: 5, parent: 2, tenant: 2, tag: "paid" },
    { id: 6, parent: 2, deleted: 1, tag: "paid" },
    { id: 7, parent: 3 },
    { id: 8, parent: 1 },
  ];
  for (const row of entries)
    await factory.insert(client, {
      tenant: 1,
      tag: null,
      deleted: null,
      code,
      ...row,
    });
  const Node = entityFromTable("Node", nodes, ["id", "tag", "code"])
    .scope(({ field }) => qe.eq(field("tenant"), qe.value(1)))
    .softDelete("deleted")
    .addEntityField("children", "Node", {
      array: true,
      condition: (p, c) => qe.eq(qe.field(p, "id"), qe.field(c, "parent")),
    })
    .addAggregateField(
      "tags",
      gql.type("Int"),
      { relation: "children", op: "countDistinct", column: "tag" },
      Number,
    )
    .addAggregateField(
      "paidCount",
      gql.type("Int"),
      {
        relation: "children",
        op: "count",
        where: ({ field }) => qe.eq(field("tag"), qe.value("paid")),
      },
      Number,
    )
    .addAggregateField(
      "maxPaid",
      gql.type("Int", false, true),
      {
        relation: "children",
        op: "max",
        column: "id",
        where: ({ field }) => qe.eq(field("tag"), qe.value("paid")),
      },
      (value) => (value == null ? null : Number(value)),
    )
    .write({ update: (data: { tag: string }) => data })
    .build();
  const statements: string[] = [];
  const app = createKataori({
    entities: { Node },
    client: {
      dialect: client.dialect,
      rawQuery(text, options) {
        statements.push(text);
        return client.rawQuery(text, options);
      },
      rawCommand: client.rawCommand.bind(client),
    },
  });
  await app.run({}, async () => {
    const node = app.runner("Node");
    for (const [minimum, ids] of [
      [1, [1]],
      [2, [1]],
      [3, []],
    ] as const) {
      statements.length = 0;
      const matches = await node.fetch({
        target: ["id"],
        where: ({ aggregate }) =>
          qe.gte(aggregate("paidCount"), qe.value(minimum)),
      });
      assert.deepEqual(
        matches.map((row) => row.id),
        ids,
      );
      assert.match(statements.join(" "), /EXISTS/i);
      assert.doesNotMatch(statements.join(" "), /COUNT\(/i);
      if (minimum > 1)
        assert.match(
          statements.join(" "),
          new RegExp("OFFSET " + (minimum - 1), "i"),
        );
    }
    statements.length = 0;
    assert.deepEqual(
      await node.fetch({
        target: ["id", "paidCount"],
        where: ({ aggregate }) => qe.gte(aggregate("paidCount"), qe.value(1)),
      }),
      [{ id: 1, paidCount: 2 }],
    );
    assert.equal(statements.join(" ").match(/COUNT\(\*\)/gi)?.length, 1);
    assert.doesNotMatch(statements.join(" "), /EXISTS/i);
    for (const target of [["id"], ["id", "paidCount"]] as const) {
      statements.length = 0;
      const matches = await node.fetchCursorPage({
        target: [...target],
        where: ({ aggregate }) => qe.gte(aggregate("paidCount"), qe.value(2)),
        orderBy: [{ field: "paidCount" }],
        limit: 3,
      });
      assert.deepEqual(matches.items, [
        target.length === 1 ? { id: 1 } : { id: 1, paidCount: 2 },
      ]);
      assert.equal(statements.join(" ").match(/COUNT\(\*\)/gi)?.length, 1);
      assert.doesNotMatch(statements.join(" "), /EXISTS/i);
    }
    const page = await node.fetchCursorPage({
      alias: "__kataori_rel0",
      limit: 1,
      target: [
        "id",
        "tags",
        "paidCount",
        { name: "children", fields: () => ["id"] },
      ],
      where: ({ field, some }) =>
        qe.and(
          qe.isNull(field("parent")),
          some("children", ({ some }) => some("children")),
        ),
    });
    assert.equal(page.nextCursor, null);
    assert.equal(page.items[0]?.id, 1);
    assert.equal(page.items[0]?.tags, 1);
    assert.equal(page.items[0]?.paidCount, 2);
    assert.equal(page.items[0]?.children.length, 3);
    assert.equal(
      (await node.findById(2, { target: ["paidCount"] }))?.paidCount,
      0,
    );
    assert.equal(
      (
        await node.findById(2, {
          target: ["paidCount"],
          scopes: { disable: ["softDelete"] },
        })
      )?.paidCount,
      1,
    );
    assert.equal(
      await node.count({
        where: ({ field, none }) =>
          qe.and(qe.isNull(field("parent")), none("children")),
      }),
      1,
    );
    assert.equal(
      await node.count({
        scopes: { disable: ["softDelete"] },
        where: ({ field, none }) =>
          qe.and(qe.isNull(field("parent")), none("children")),
      }),
      0,
    );
    assert.equal(
      await node.count({
        where: ({ some }) =>
          some("children", ({ field }) =>
            qe.and(
              qe.startsWith(field("code"), code.slice(0, 8)),
              qe.nullSafeEq(field("code"), qe.value(code)),
            ),
          ),
      }),
      2,
    );
    assert.equal(
      await node.count({
        where: ({ field }) => qe.endsWith(field("code"), code.slice(-8)),
      }),
      6,
    );
    // A NULL seek key can fall inside a run of ties, on either side of the non-NULL rows.
    for (const field of ["maxPaid", "tag"] as const) {
      for (const nulls of ["first", "last"] as const) {
        for (const direction of ["ASC", "DESC"] as const) {
          const orderBy = [
            field === "maxPaid"
              ? { field, nulls, direction }
              : { column: field, nulls, direction },
          ];
          const values: number[] = [];
          let after: string | undefined;
          do {
            const result = await node.fetchCursorPage({
              target:
                field === "maxPaid"
                  ? ["id", "paidCount"]
                  : ["id", { name: "children", fields: () => ["id"] }],
              orderBy,
              limit: 2,
              after,
              aggregatePageStrategy: "childIndex",
            });
            values.push(...result.items.map((row) => row.id));
            assert.ok(values.length <= 6);
            after = result.nextCursor ?? undefined;
          } while (after);
          const present = field === "maxPaid" ? [1] : [3, 4];
          const missing = [1, 2, 3, 4, 7, 8].filter(
            (id) => !present.includes(id),
          );
          if (direction === "DESC") {
            present.reverse();
            missing.reverse();
          }
          assert.deepEqual(
            values,
            nulls === "first"
              ? [...missing, ...present]
              : [...present, ...missing],
          );
        }
      }
    }
    statements.length = 0;
    const paid = await node.fetchCursorPage({
      alias: "__kataori_metric0",
      target: ["id", "paidCount", { name: "children", fields: () => ["id"] }],
      where: ({ aggregate }) =>
        qe.and(
          qe.gte(aggregate("paidCount"), qe.value(1)),
          qe.lt(aggregate("paidCount"), qe.value(3)),
        ),
      orderBy: [{ field: "paidCount", direction: "DESC" }],
      limit: 1,
    });
    assert.equal(paid.items[0]?.id, 1);
    assert.equal(paid.items[0]?.paidCount, 2);
    assert.equal(paid.items[0]?.children.length, 3);
    assert.equal(paid.nextCursor, null);
    const sharedSql = statements.join(" ");
    assert.equal(sharedSql.match(/COUNT\(\*\)/gi)?.length, 1);
    for (const scopes of [undefined, { disable: ["softDelete"] }]) {
      assert.equal(
        await node.count({
          scopes,
          where: ({ aggregate }) => qe.gt(aggregate("paidCount"), qe.value(0)),
        }),
        scopes ? 2 : 1,
      );
    }
    assert.equal(
      await node.count({
        where: ({ some }) =>
          some("children", ({ aggregate }) =>
            qe.isNotNull(aggregate("maxPaid")),
          ),
      }),
      0,
    );
    const mixed = await node.fetchCursorPage({
      target: ["id", "tags", "paidCount"],
      where: ({ aggregate }) => qe.eq(aggregate("paidCount"), qe.value(2)),
      orderBy: [{ field: "tags" }],
      limit: 2,
    });
    assert.deepEqual(mixed.items, [{ id: 1, tags: 1, paidCount: 2 }]);
    const ordered = {
      target: node.select([
        "id",
        "paidCount",
        { name: "children", tableAlias: "c", fields: () => ["id"] },
      ]),
      orderBy: [{ field: "paidCount", direction: "DESC" }],
      limit: 1,
    } as const;
    const list = (after?: string) =>
      node.fetchCursorPage({
        ...ordered,
        after,
        where: ({ field, aggregate }) =>
          qe.or(
            qe.and(
              qe.isNull(field("parent")),
              qe.eq(aggregate("paidCount"), qe.value(0)),
            ),
            qe.and(
              qe.eq(qe.field("c", "id"), qe.value(3)),
              qe.gte(aggregate("paidCount"), qe.value(2)),
            ),
          ),
      });
    statements.length = 0;
    const first = await list();
    assert.deepEqual(
      first.items.map((row) => [row.id, row.paidCount, row.children.length]),
      [[1, 2, 3]],
    );
    assert.equal(statements.join(" ").match(/COUNT\(\*\)/gi)?.length, 1);
    assert.ok(first.nextCursor);
    statements.length = 0;
    const next = await list(first.nextCursor);
    assert.deepEqual(next.items, [{ id: 2, paidCount: 0, children: [] }]);
    assert.equal(next.nextCursor, null);
    assert.equal(statements.join(" ").match(/COUNT\(\*\)/gi)?.length, 1);
    assert.equal(
      await node.count({
        where: ({ aggregate }) => qe.isNull(aggregate("maxPaid")),
      }),
      5,
    );
    assert.equal(
      await node.count({
        where: ({ some }) =>
          some("children", ({ aggregate }) =>
            qe.eq(aggregate("paidCount"), qe.value(0)),
          ),
      }),
      2,
    );
    assert.equal(
      await node.count({
        where: ({ aggregate }) =>
          qe.exists({
            from: qe.table(nodes.name, [], "w"),
            select: [qe.raw("1")],
            where: qe.and(
              qe.eq(qe.field("w", "id"), qe.value(1)),
              qe.gt(aggregate("paidCount"), qe.value(0)),
            ),
          }),
      }),
      1,
    );
    let hasPaidChild: BooleanValueExpression | undefined;
    assert.equal(
      await node.count({
        where: ({ some }) => {
          hasPaidChild = some("children", ({ field }) =>
            qe.eq(field("tag"), qe.value("paid")),
          );
          return hasPaidChild;
        },
      }),
      1,
    );
    assert.ok(hasPaidChild);
    assert.equal(
      (
        await node.updateWhere({
          data: { tag: "matched" },
          where: ({ aggregate }) =>
            qe.and(hasPaidChild!, qe.gte(aggregate("paidCount"), qe.value(2))),
        })
      ).affectedRows,
      1,
    );
  });
  const f = (c: string) => qe.field("n", c);
  const parentsOfPaid = {
    from: qe.table(nodes.name, [], "child"),
    select: [qe.field("child", "parent")],
    where: qe.eq(qe.field("child", "tag"), qe.value("paid")),
  };
  const excluded = {
    from: qe.table(nodes.name, [], "n"),
    select: [f("id")],
    where: qe.notIn(f("id"), parentsOfPaid),
  };
  for (const rows of [
    await client.rawQuery(client.sql.query(excluded)),
    await client.executeQuery(client.sql.compileQuery(excluded)),
  ]) {
    assert.deepEqual(
      rows.map((row) => Number(row.id)).sort((a, b) => a - b),
      [3, 4, 5, 6, 7, 8],
    );
  }
  const report = {
    from: qe.table(nodes.name, [], "n"),
    select: [
      qe.countDistinct(
        qe.caseWhen(qe.nullSafeEq(f("tag"), qe.value("paid")), f("parent")),
        "parents",
      ),
      qe.fn(
        "SUM",
        [
          qe.caseWhen(
            qe.nullSafeEq(f("tag"), qe.value(null)),
            qe.value(1),
            qe.value(0),
          ),
        ],
        "missing",
      ),
    ],
  };
  for (const rows of [
    await client.rawQuery(client.sql.query(report)),
    await client.executeQuery(client.sql.compileQuery(report)),
  ]) {
    assert.equal(Number(rows[0].parents), 2);
    assert.equal(Number(rows[0].missing), 3);
  }
}
