import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export function verifyEntityScaffold(
  project: string,
  run: (args: string[], status?: number, cwd?: string) => string,
) {
  const dir = path.join(project, "scaffold");
  mkdirSync(dir);
  writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  const schemaFile = path.join(dir, "physical.ts");
  const source = `import {column,table} from "@kataori/db/schema";
export const memberRows = table("members", {
  tenant:column.uuidv7(), id:column.integer(), private_note:column.text(),
}, {primaryKey:["tenant","id"]});
export const posts = table("posts",{
  id:column.integer(),tenant:column.uuid(),owner:column.integer(),label:column.text(),
},{primaryKey:["id"],foreignKeys:{owner_fk:{
  columns:["tenant","owner"],references:{table:"members",columns:["tenant","id"]},
}}});
export const audit = table("audit",{label:column.text()});
`;
  writeFileSync(schemaFile, source);
  const config = path.join(dir, "kataori-migration.config.ts");
  const settings = `import {defineMigrationConfig} from "@kataori/migration";
import {memberRows,posts,audit} from "./physical.js";
export default defineMigrationConfig({dialect:"postgres",tables:[posts,audit,memberRows],
  connect(){throw Error("unexpected database access")}});
`;
  writeFileSync(config, settings);
  const args = [
    "scaffold-entities",
    "--schema",
    "physical.ts",
    "--out",
    "entities",
  ];
  const output = path.join(dir, "entities");
  const scaffold = () => run(args, 0, dir);
  assert.match(
    run(["scaffold-entities", "--out", "migrations/entities"], 1, dir),
    /outside the migration history/,
  );
  writeFileSync(
    path.join(dir, "incomplete.ts"),
    'export {posts} from "./physical.js";\n',
  );
  assert.match(
    run(["scaffold-entities", "--schema", "incomplete.ts"], 1, dir),
    /Export the configured table members/,
  );
  assert.ok(!existsSync(output));
  const first = scaffold();
  assert.match(first, /Skipped audit/);
  assert.match(first, /Created entity.members.ts/);
  assert.ok(!existsSync(path.join(output, "entity.audit.ts")));
  // Dynamically assembled CommonJS exports are available under the Node ESM default import.
  writeFileSync(
    path.join(dir, "schema.cjs"),
    `const {table,column}=require("@kataori/db/schema");
const users=table("users",{id:column.integer()},{primaryKey:["id"]});
module.exports=Object.fromEntries([["users",users]]);`,
  );
  writeFileSync(
    path.join(dir, "config.cjs"),
    'module.exports={dialect:"mysql",tables:[require("./schema.cjs").users]};',
  );
  run(
    [
      "scaffold-entities",
      "--config",
      "config.cjs",
      "--schema",
      "schema.cjs",
      "--out",
      "from-cjs",
    ],
    0,
    dir,
  );
  const managed = path.join(output, "schema.generated.ts");
  const original = readFileSync(managed, "utf8");
  assert.match(original, /physical\.js/);
  assert.ok(!original.includes("kataori-migration.config"));
  assert.match(scaffold(), /Kept entity.members.ts/);
  assert.equal(readFileSync(managed, "utf8"), original);
  const editable = path.join(output, "entity.posts.ts");
  const posts = readFileSync(editable, "utf8")
    .replace("// .addEntityField", ".addEntityField")
    .replace('["id"])', '["id", "label"])')
    .replace(
      ".build();",
      '.addEntityField("virtualOwner", "Entity_members", source.relations["owner_fk"])\n  .build();',
    );
  writeFileSync(editable, posts);
  writeFileSync(
    schemaFile,
    source
      .replaceAll("owner:", "editor:")
      .replaceAll('"owner"', '"editor"')
      .replace(
        "owner_fk:{",
        'new_fk:{columns:["tenant","editor"],references:{table:"members",columns:["tenant","id"]}},owner_fk:{',
      ),
  );
  assert.match(scaffold(), /Generated/);
  assert.match(readFileSync(managed, "utf8"), /new_fk/);
  assert.equal(readFileSync(editable, "utf8"), posts);

  // A config can also keep tables private. The inferred tuple preserves their types.
  run(["scaffold-entities", "--out", "inline"], 0, dir);
  writeFileSync(
    path.join(dir, "probe.ts"),
    `import assert from "node:assert/strict";
import {qe, type QueryResponse} from "@kataori/db";
import {graphql} from "graphql";
import {createKataori, createQueryRunner, type EntityPrimaryKeyData} from "@kataori/entity";
import {Entity_members} from "./entities/entity.members.js";
import {Entity_posts} from "./entities/entity.posts.js";
import {Entity_members as inline} from "./inline/entity.members.js";
import {Entity_users} from "./from-cjs/entity.users.js";
assert.deepEqual(Entity_users.idColumns,["id"]);
const runner=createQueryRunner({Entity_members,Entity_posts});
function checkTypes() {
  const key:EntityPrimaryKeyData<typeof inline>={tenant:"example",id:1};
  // @ts-expect-error a CommonJS schema retains its integer primary key in ESM
  const invalidCjs:EntityPrimaryKeyData<typeof Entity_users> = {id:"invalid"};
  // @ts-expect-error composite key requires an integer
  const invalid:EntityPrimaryKeyData<typeof Entity_members>={tenant:"example",id:"one"};
  const query: Promise<{label:string}[]> = runner("Entity_posts").fetch({target:["label"]});
  // @ts-expect-error physical private_note is not a public field
  runner("Entity_members").fetch({target:["private_note"]});
  void [key,invalid,invalidCjs,query];
}
void checkTypes;
assert.deepEqual(Entity_members.idColumns,["tenant","id"]);
assert.deepEqual(Object.keys(Entity_members.fields),["tenant","id"]);
assert.equal(String(inline.generatedColumns?.[0].generate()).charAt(14),"7");
const relation=Entity_posts.relations["via_owner_fk"];
assert.equal(relation.childEntity,Entity_members.name);
assert.deepEqual(relation.condition("p","m",{}),qe.and(
  qe.eq(qe.field("p","tenant"),qe.field("m","tenant")),
  qe.eq(qe.field("p","editor"),qe.field("m","id")),
));
assert.equal(Entity_posts.relations.virtualOwner.childEntity,Entity_members.name);
const app = createKataori({
  entities: {Entity_members, Entity_posts},
  client: {
    dialect: "postgres",
    async rawQuery(sql) {
      assert.doesNotMatch(sql, /"label"/);
      return [[7]] as unknown as QueryResponse;
    },
    async rawCommand() { throw Error("Unexpected write"); }
  },
}).entityQuery("posts", {entity: "Entity_posts"});
const response = await graphql({
  schema: app.build().schema,
  source: "query($show:Boolean!){posts { ...Selected }} fragment Selected on Entity_posts { id label @include(if:$show) }",
  variableValues: {show: false},
});
assert.equal(response.errors, undefined);
assert.equal(JSON.stringify(response.data), JSON.stringify({posts:[{id:7}]}));
`,
  );
  writeFileSync(
    path.join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        module: "NodeNext",
        target: "ES2022",
        strict: true,
        allowJs: true,
        skipLibCheck: true,
        outDir: "build",
        types: ["node"],
      },
      include: ["probe.ts"],
    }),
  );
  execFileSync(
    process.execPath,
    [
      path.join(process.cwd(), "node_modules/typescript/bin/tsc"),
      "-p",
      "tsconfig.json",
    ],
    { cwd: dir, stdio: "pipe" },
  );
  execFileSync(process.execPath, ["build/probe.js"], {
    cwd: dir,
    stdio: "pipe",
  });
  writeFileSync(
    config,
    settings.replace("[posts,audit,memberRows]", "[memberRows]"),
  );
  assert.match(scaffold(), /Review obsolete Entity file: entity.posts.ts/);
  assert.equal(readFileSync(editable, "utf8"), posts);
  writeFileSync(managed, "// owned by the application\n");
  assert.match(run(args, 1, dir), /unrecognized file/);
  assert.equal(readFileSync(managed, "utf8"), "// owned by the application\n");
}
