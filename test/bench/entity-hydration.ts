import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createSqlGenerator, qe } from "@kataori/db";
import { EntityBuilder } from "../../packages/entity/src/builder/EntityBuilder.js";
import { gql } from "../../packages/entity/src/builder/gql.js";
import { buildQuery } from "../../packages/entity/src/runner/query.js";
import { QueryBuilder } from "../../packages/entity/src/runner/queryBuilder.js";
import type { EntityPlan } from "../../packages/entity/src/runner/resultResolver.js";
import type { TargetFields } from "../../packages/entity/src/types.js";

// Run each case in its own process so feedback, GC and high-water RSS are independent.
const scenario = process.argv[2];
assert.ok(
  ["small", "wide", "mixed", "custom", "to-one", "composite"].includes(
    scenario,
  ),
);
const mode = process.argv[3] ?? "hydrate";
assert.ok(mode === "hydrate" || mode === "full");
const deep = scenario === "to-one";
const composite = scenario === "composite";
const width = ["wide", "mixed", "custom"].includes(scenario) ? 20 : 2;
const parents = scenario === "small" ? 4 : 1500;
const repetitions = deep || composite ? 4 : 1;
const base = new EntityBuilder(
  "Parent",
  "parents",
  composite ? ["id", "key"] : "id",
);
const type = gql.type("String");
const target: TargetFields[number][] = [];
for (let i = 0; i < width; i++) {
  const name = "f" + i;
  const custom = scenario === "custom" || (scenario === "mixed" && i % 2 === 0);
  base.addField(
    name,
    type,
    name,
    custom ? (values) => String(values[0]) + "!" : undefined,
  );
  target.push(name);
}
const condition = (p: string, c: string) =>
  qe.eq(qe.field(p, "id"), qe.field(c, "parent_id"));
const Leaf = new EntityBuilder("Leaf", "leaves", "id")
  .addField("value", type)
  .build();
const Owner = new EntityBuilder("Owner", "owners", "id")
  .addField("label", type)
  .addEntityField("leaves", Leaf, { array: true, condition })
  .build();
if (deep) {
  base.addEntityField("owner", Owner, { array: false, condition });
  target.push({
    name: "owner",
    fields: () => ["label", { name: "leaves", fields: () => ["value"] }],
  });
}
base.scope("tenant", Number, ({ ctx, field }) =>
  qe.eq(field("tenant"), qe.value(ctx)),
);
const sql = createSqlGenerator("postgres");
const builder = new QueryBuilder({ Parent: base.build(), Owner, Leaf }, sql);
const args = { entity: "Parent", ctx: 1, target };
function compile(ctx: number) {
  const plan = builder.compile({ ...args, ctx });
  return { plan, sql: buildQuery(plan.query, sql) };
}
const initial = compile(1);
assert.notEqual(initial.sql, compile(2).sql);
const data: unknown[][] = [];
function fill(plan: EntityPlan, row: unknown[], p: number, repeat: number) {
  for (const field of plan.fields) {
    for (const input of field.inputs) {
      if (typeof input === "number") row[input] = p + "|" + field.name;
      else fill(input.plan, row, p, repeat);
    }
  }
  const absent = deep && (p % 7 === 0 || (p % 5 === 0 && repeat === 0));
  if (plan.name === "Parent") {
    row[plan.unique[0]] = composite ? Math.floor(p / 3) : p;
    if (composite) row[plan.unique[1]] = [1, "1", "x|:1"][p % 3];
  } else
    row[plan.unique[0]] = absent ? null : plan.name === "Owner" ? p : repeat;
}
for (let p = 0; p < parents; p++)
  for (let repeat = 0; repeat < repetitions; repeat++) {
    const row: unknown[] = [];
    fill(initial.plan.plan, row, p, repeat);
    data.push(row);
  }
function run(rows: unknown[][]) {
  const compiled = mode === "full" ? compile(1) : initial;
  const carry = new Map();
  for (const row of rows) compiled.plan.resolver(carry, {}, row);
  return compiled.plan.resolver.finish(carry);
}
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const expected = run(data);
assert.equal(expected.length, parents);
if (deep) {
  assert.equal(expected[0].owner, null);
  assert.equal((expected[5].owner as { leaves: unknown[] }).leaves.length, 3);
}
const resultHash = hash(expected);
const one = data.slice(0, 1);
for (let i = 0; i < 100; i++) {
  run([]);
  run(one);
}
const warmUntil = performance.now() + Number(process.env.BENCH_WARM_MS ?? 3000);
let runs = 0;
while (performance.now() < warmUntil) {
  run(data);
  runs++;
}
const iterations = scenario === "small" ? 100 : 1;
const timings: number[] = [];
if (process.env.BENCH_TRACE) console.log("BEGIN_SAMPLES");
for (let i = 0; i < 21; i++) {
  const start = performance.now();
  for (let j = 0; j < iterations; j++) run(data);
  timings.push((performance.now() - start) / iterations);
}
if (process.env.BENCH_TRACE) console.log("END_SAMPLES");
global.gc?.();
const heapBefore = process.memoryUsage().heapUsed;
const carry = new Map();
for (const row of data) initial.plan.resolver(carry, {}, row);
const result = initial.plan.resolver.finish(carry);
global.gc?.();
const retained = process.memoryUsage().heapUsed - heapBefore;
assert.equal(hash(result), resultHash);
assert.equal(carry.size, parents);
timings.sort((a, b) => a - b);
console.log(
  JSON.stringify({
    scenario,
    mode,
    rows: data.length,
    warmRuns: runs,
    medianMs: timings[10],
    p95Ms: timings[19],
    retainedBytes: retained,
    maxRssKiB: process.resourceUsage().maxRSS,
    resultHash,
    sqlHash: hash(initial.sql),
  }),
);
