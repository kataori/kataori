import assert from "node:assert/strict";
import { type DBClient, qe, sqlFor } from "@kataori/db";
import { column, table } from "@kataori/db/schema";
import {
  createQueryRunner,
  EntityBuilder,
  entityFromTable,
  gql,
} from "@kataori/entity";

type Compare = (
  label: string,
  methods: Record<string, () => Promise<unknown>>,
) => Promise<void>;

export async function measureLookups(
  db: DBClient,
  compare: Compare,
  report: (record: object) => void,
) {
  const sql = sqlFor(db);
  const builder = new EntityBuilder("Row", "lookup_rows", "id")
    .scope("tenant", Number, ({ ctx, field }) =>
      qe.eq(field("tenant"), qe.value(ctx)),
    )
    .addColumn("id", gql.type("Int"), Number)
    .addColumn("label", gql.type("String"), String);
  const Row = builder.primaryKey({ id: String }).build();
  const declaredRow = builder
    .primaryKey({
      id: { column: column.integer(), parse: (id: string) => Number(id) },
    })
    .build();
  await db.rawCommand(
    "CREATE TABLE lookup_rows (id INT PRIMARY KEY, tenant INT NOT NULL, label VARCHAR(30) NOT NULL)",
  );
  for (let start = 1; start <= 2000; start += 200) {
    const tuples = Array.from({ length: 200 }, (_, i) => {
      const id = start + i;
      return `(${id},${1 + (id % 2)},'row${id}')`;
    });
    await db.rawCommand("INSERT INTO lookup_rows VALUES " + tuples.join(","));
  }
  let bytes = 0;
  const client = {
    dialect: db.dialect,
    rawCommand: db.rawCommand.bind(db),
    rawQuery: (text: string, options?: Parameters<DBClient["rawQuery"]>[1]) => {
      bytes = Buffer.byteLength(text);
      return db.rawQuery(text, options);
    },
  };
  const runner = createQueryRunner({ Row }, { client })("Row");
  const declared = createQueryRunner({ Row: declaredRow }, { client })("Row");
  const source = table(
    "lookup_rows",
    {
      id: column.integer(),
      tenant: column.integer(),
      label: column.varchar(30),
    },
    { primaryKey: ["id"] },
  );
  const Typed = entityFromTable("Typed", source, ["id", "label"])
    .scope("tenant", Number, ({ ctx, field }) =>
      qe.eq(field("tenant"), qe.value(ctx)),
    )
    .build();
  const typed = createQueryRunner({ Typed }, { client })("Typed");
  for (const size of [10, 100, 500]) {
    const ids = Array.from({ length: size }, (_, i) =>
      String(2 * (((i * 53) % 980) + 1)),
    );
    ids.splice(0, 5, "02", "2", "99999", "3", "2");
    const manual = () => runner.findByIds(ids, { ctx: 1, target: ["label"] });
    const declaredSlots = () =>
      declared.findByIds(ids, { ctx: 1, target: ["label"] });
    const typedSlots = () =>
      typed.findByIds(ids.map(Number), { ctx: 1, target: ["label"] });
    // This normalization is valid only for the benchmark's small INT primary key.
    const inList = async () => {
      const numeric = ids.map(Number);
      const rows = await runner.fetch({
        ctx: 1,
        target: ["id", "label"],
        where: ({ field }) => qe.in(field("id"), [...new Set(numeric)]),
      });
      const labels = new Map(rows.map(({ id, label }) => [id, { label }]));
      return numeric.map((id) => labels.get(id) ?? null);
    };
    const slots = async () => {
      const json = sql.escape(JSON.stringify(ids));
      const input =
        db.dialect === "mysql"
          ? "JSON_TABLE(" +
            json +
            ", '$[*]' COLUMNS(pos FOR ORDINALITY, k INT PATH '$')) AS request"
          : "json_array_elements_text(" +
            json +
            "::json) WITH ORDINALITY AS request(k,pos)";
      const key =
        db.dialect === "mysql" ? "request.k" : "CAST(request.k AS INTEGER)";
      const statement =
        "SELECT r.label FROM " +
        input +
        " LEFT JOIN lookup_rows r ON r.id=" +
        key +
        " AND r.tenant=1 ORDER BY request.pos";
      const rows = await client.rawQuery(statement);
      return rows.map(({ label }) =>
        label == null ? null : { label: String(label) },
      );
    };
    const expected = ids.map((key) => {
      const id = Number(key);
      return id <= 2000 && id % 2 === 0 ? { label: "row" + id } : null;
    });
    const methods = { manual, declaredSlots, typedSlots, inList, slots };
    for (const [method, lookup] of Object.entries(methods)) {
      assert.deepEqual(await lookup(), expected);
      report({ label: "lookup-" + size, method, bytes });
    }
    await compare("lookup-" + size, methods);
  }

  // Use PostgreSQL CHAR semantics and an explicit PAD SPACE collation on MySQL.
  await db.rawCommand(
    "CREATE TABLE lookup_text (id CHAR(6) " +
      (db.dialect === "mysql"
        ? "CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci "
        : "") +
      "PRIMARY KEY, label VARCHAR(30) NOT NULL)",
  );
  await db.rawCommand(
    "INSERT INTO lookup_text VALUES ('ab','one'),('cd','two')",
  );
  const Text = new EntityBuilder("Text", "lookup_text", "id")
    .addColumn("label", gql.type("String"), String)
    .build();
  const keys = ["ab", "ab ", "cd", "zz", "ab"];
  const reference = await createQueryRunner(
    { Text },
    { client: db },
  )("Text").findByIds(keys, { target: ["label"] });
  assert.deepEqual(reference, [
    { label: "one" },
    { label: "one" },
    { label: "two" },
    null,
    { label: "one" },
  ]);
  const found = await db.rawQuery(
    "SELECT id,label FROM lookup_text WHERE id IN (" +
      keys.map((k) => sql.escape(k)).join(",") +
      ")",
  );
  const byString = new Map(
    found.map((r) => [String(r.id), { label: r.label }]),
  );
  assert.notDeepEqual(
    keys.map((k) => byString.get(k) ?? null),
    reference,
  );
  const json = sql.escape(JSON.stringify(keys));
  const input =
    db.dialect === "mysql"
      ? "JSON_TABLE(" +
        json +
        ", '$[*]' COLUMNS(pos FOR ORDINALITY,k CHAR(6) PATH '$')) request"
      : "json_array_elements_text(" +
        json +
        "::json) WITH ORDINALITY AS request(k,pos)";
  const rows = await db.rawQuery(
    "SELECT r.label FROM " +
      input +
      " LEFT JOIN lookup_text r ON r.id=CAST(request.k AS CHAR(6)) ORDER BY request.pos",
  );
  assert.deepEqual(
    rows.map((r) => (r.label == null ? null : { label: r.label })),
    reference,
  );
  report({
    label: "CHAR(6) aliases",
    stringMapMatches: false,
    dbSlotsMatch: true,
  });
}
