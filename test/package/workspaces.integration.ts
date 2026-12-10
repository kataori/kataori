import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { verifyMigrationBundle } from "./helpers/migration-bundle-cases.js";
import { verifyMigrationCli } from "./helpers/migration-cli-cases.js";

const root = process.cwd();
test("packed workspaces support both GraphQL peer versions", async (t) => {
  const archives = mkdtempSync(path.join(tmpdir(), "kataori-pack-"));
  try {
    for (const name of ["db", "entity", "migration", "cli"]) {
      execFileSync(
        "yarn",
        [
          "workspace",
          `@kataori/${name}`,
          "pack",
          "--out",
          path.join(archives, `${name}.tgz`),
        ],
        { cwd: root, stdio: "pipe" },
      );
    }
    for (const major of [16, 17] as const) {
      await t.test(`GraphQL ${major} in ESM and CommonJS`, () =>
        verifyWorkspaces(archives, major),
      );
    }
  } finally {
    rmSync(archives, { recursive: true, force: true });
  }
});

function verifyWorkspaces(archives: string, major: 16 | 17) {
  const scratch = mkdtempSync(path.join(tmpdir(), "kataori-workspaces-"));
  try {
    const modules = path.join(scratch, "node_modules");
    let cli: string | undefined;
    for (const name of ["db", "entity", "migration", "cli"]) {
      const archive = path.join(archives, `${name}.tgz`);
      const destination = path.join(modules, "@kataori", name);
      mkdirSync(destination, { recursive: true });
      execFileSync("tar", [
        "-xzf",
        archive,
        "--strip-components=1",
        "-C",
        destination,
      ]);
      const manifest = JSON.parse(
        readFileSync(path.join(destination, "package.json"), "utf8"),
      );
      assert.ok(!JSON.stringify(manifest.dependencies).includes("workspace:"));
      if (name === "cli") {
        assert.equal(typeof manifest.bin?.kataori, "string");
        cli = path.join(destination, manifest.bin.kataori);
      } else {
        assert.equal(manifest.bin?.kataori, undefined);
      }
      if (name === "db" || name === "entity") {
        assert.equal(manifest.peerDependencies.graphql, "^16.14.2 || ^17.0.0");
      }
    }
    for (const dependency of [
      "graphql",
      "sqlstring",
      "postgres-array",
      "@types/node",
      "cac",
      "esbuild",
      "pg",
      "mysql2",
    ]) {
      const target = path.join(modules, dependency);
      mkdirSync(path.dirname(target), { recursive: true });
      const installed =
        dependency === "graphql" && major === 17 ? "graphql17" : dependency;
      symlinkSync(path.join(root, "node_modules", installed), target);
    }
    assert.ok(cli);
    verifyMigrationCli(scratch, cli);
    verifyMigrationBundle(scratch, cli);
    const body = `
for (const name of ["db","entity","migration"]) {
  const testing = await loadTesting("@kataori/" + name + "/testing");
  assert.equal(typeof testing.insertWithChildren, "function");
  const recorder = testing.createSqlRecorder();
  const {count} = await recorder.capture(() => recorder.logger("SELECT 1"));
  assert.equal(count,1);
}
assert.deepEqual(aggregatePageStrategy, {standard:'standard',childIndex:'childIndex'});
assert.ok(Object.isFrozen(aggregatePageStrategy));
assert.equal(errorCode, standaloneErrorCode);
assert.deepEqual(errorCode, { BAD_USER_INPUT: "BAD_USER_INPUT", FORBIDDEN: "FORBIDDEN", ENTITY_NOT_FOUND: "ENTITY_NOT_FOUND" });
const physical=table("physical_users",{id:column.smallint(),name:column.varchar(40)},{primaryKey:["id"]});
const linked=table("physical_posts",{id:column.integer(),authorId:column.smallint()},{primaryKey:["id"],foreignKeys:{posts_author:{columns:["authorId"],references:{table:physical.name,columns:["id"]},onDelete:"CASCADE"}}});
assert.match(generateMigration({dialect:"postgres",tables:[linked,physical]}).sql,/FOREIGN KEY.*REFERENCES.*physical_users/);
const projection=entityFromTable("PhysicalUser",physical,["id","name"]).globalId("id",gql.globalId("PhysicalUser","user")).build();
const generated=column.uuidv7().generate();
assert.equal(generated[14],"7");
assert.equal(globalId.decode(globalId.encode("user",generated),"user"),generated);
assert.throws(()=>globalId.decode(globalId.encode("post",generated),"user"));
const keys=[qe.field("p","tenant"),qe.field("p","id")];
const keyQuery={from:qe.table("posts",[],"p"),select:keys,where:qe.not(qe.tupleIn(keys,[[1,2],[1,3]]))};
assert.deepEqual(createSqlGenerator("postgres").compileQuery(keyQuery).values,[1,2,1,3]);
assert.equal(projection.baseTable,"physical_users");
const initial=generateMigration({dialect:"postgres",tables:[physical]});
assert.match(initial.sql,/CREATE TABLE/);
assert.match(initial.sql,/SMALLINT/);
assert.match(generateMigration({dialect:"mysql",tables:[table("tiny_values",{value:column.tinyint()})]}).sql,/TINYINT/);
assert.equal(generateMigration({dialect:"postgres",tables:[physical],previous:parseSnapshot(serializeSnapshot(initial.snapshot))}).sql,"");
const User = new EntityBuilder("User", "users", "id")
  .contextColumn("tenant", "tenant_id", raw => raw, ctx => ctx.tenantId)
  .timestamps({now:()=>new Date("2026-01-01T00:00:00Z")})
  .write({create: data => ({name:data.name})})
  .addColumn("id", gql.type("Int"), Number)
  .addColumn("name", gql.type("String"), String)
  .defaultSelection(["id","name"]).build();
const statements=[];
const client={dialect:"postgres",rawQuery:async()=>[[1,"Alice"]],rawCommand:async sql=>{statements.push(sql);return {insertId:0,affectedRows:1,changedRows:1};}};
const UserID=gql.globalId("User","user");
const OrderID=gql.bigintId("Order","ord");
const app=createKataori({entities:{User},client,types:[UserID,OrderID]});
await app.run({tenantId:7},async()=>{
  assert.deepEqual(await app.runner("User").findById(1),{id:1,name:"Alice"});
  assert.deepEqual(await app.runner("User").fetchPage({target:["id","name"],limit:1}),{items:[{id:1,name:"Alice"}],hasNextPage:false});
  await app.runner("User").create({data:{name:"Alice"}});
});
assert.match(statements[0],/tenant_id/);assert.match(statements[0],/created_at/);
app.query("ready",{type:gql.type("Boolean"),resolve:()=>true})
  .subscription("userChanged",{type:gql.type("User"),async *subscribe(){yield {id:1,name:"Alice"};}});
app.query("echoID",{type:gql.type(UserID),args:{id:gql.type(UserID)},resolve:({args})=>{assert.equal(args.id,"42");return args.id;}});
const {graphql,parse,subscribe}=require("graphql");
app.query("orderID",{type:gql.type(OrderID),args:{id:gql.type(OrderID)},resolve:({args})=>{assert.equal(args.id,"9007199254740993");return args.id;}});
const orderResult=await graphql({schema:app.build().schema,source:'{orderID(id:"ord_9007199254740993")}',contextValue:{tenantId:7}});
assert.equal(orderResult.errors,undefined);assert.equal(orderResult.data.orderID,"ord_9007199254740993");
const publicID="user:42";
for(const request of [{source:"query($id:UserID!){echoID(id:$id)}",variableValues:{id:publicID}},{source:"{echoID(id:"+JSON.stringify(publicID)+")}"}]){
 const result=await graphql({schema:app.build().schema,...request,contextValue:{tenantId:7}});
 assert.equal(result.errors,undefined);assert.equal(result.data.echoID,publicID);
}
const stream=await subscribe({schema:app.build().schema,document:parse("subscription {userChanged {id name}}"),contextValue:{tenantId:7}});
const events=[];
for await(const event of stream) events.push(event.data.userChanged.name);
assert.deepEqual(events,["Alice"]);
const unconfigured=createQueryRunner({User});
await assert.rejects(unconfigured("User").count({ctx:{tenantId:7}}),/No database client configured/);
assert.equal(await unconfigured.withClient(client)("User").exists({ctx:{tenantId:7}}),true);
assert.equal(new MysqlPoolClient({}).dialect,"mysql");
assert.equal(new PostgresClient({}).dialect,"postgres");
assert.equal(createSqlGenerator("postgres").nodes.fieldInCondition(qe.field("u","id")), '\\"u\\".\\"id\\"');
assert.throws(()=>require.resolve("sasat"),{code:"MODULE_NOT_FOUND"});
assert.throws(()=>require.resolve("@sasat/db"),{code:"MODULE_NOT_FOUND"});
`;
    for (const mode of ["module", "commonjs"] as const) {
      const imports =
        mode === "module"
          ? `const loadTesting = name => import(name); import assert from 'node:assert/strict'; import {createRequire} from 'node:module'; const require=createRequire(import.meta.url); import {EntityBuilder,gql,createKataori,createQueryRunner,entityFromTable,globalId,errorCode,aggregatePageStrategy} from '@kataori/entity'; import {errorCode as standaloneErrorCode} from '@kataori/entity/errorCode'; import {QExpr as qe,createSqlGenerator} from '@kataori/db'; import {column,table} from '@kataori/db/schema'; import {generateMigration,parseSnapshot,serializeSnapshot} from '@kataori/migration'; import {MysqlPoolClient} from '@kataori/db/mysql'; import {PostgresClient} from '@kataori/db/postgres';`
          : `const loadTesting = require; const assert=require('node:assert/strict'); const {EntityBuilder,gql,createKataori,createQueryRunner,entityFromTable,globalId,errorCode,aggregatePageStrategy}=require('@kataori/entity'); const {errorCode:standaloneErrorCode}=require('@kataori/entity/errorCode'); const {QExpr:qe,createSqlGenerator}=require('@kataori/db'); const {column,table}=require('@kataori/db/schema'); const {generateMigration,parseSnapshot,serializeSnapshot}=require('@kataori/migration'); const {MysqlPoolClient}=require('@kataori/db/mysql'); const {PostgresClient}=require('@kataori/db/postgres');`;
      const entry = path.join(
        scratch,
        mode === "module" ? "probe.mjs" : "probe.cjs",
      );
      writeFileSync(
        entry,
        imports +
          `\n(async()=>{${body}})().catch(error=>{console.error(error);process.exitCode=1;});`,
      );
      execFileSync(process.execPath, [entry], { cwd: scratch, stdio: "pipe" });
    }
    const readme = readFileSync(
      path.join(modules, "@kataori/entity/README.md"),
      "utf8",
    );
    const example = readme.match(/```ts\n([\s\S]*?)```/)?.[1];
    assert.ok(example, "published README must contain its runnable example");
    const compiledExample = ts.transpileModule(example, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
      },
    }).outputText;
    writeFileSync(
      path.join(scratch, "readme.cjs"),
      `
const assert=require('node:assert/strict');
const entity=require('@kataori/entity');
let queries=0,releases=0,fail=false;const results=[];
class ExampleClient {
  dialect='mysql';
  async rawQuery(){queries++;if(fail)throw new Error('readme query failed');return [[1,'Alice']];}
  async release(){releases++;}
}
const execute = new Function('require','exports','console', 'return (async()=>{'+${JSON.stringify(compiledExample)}+'})()');
const run=()=>execute(name=>{if(name==='@kataori/entity')return entity;if(name==='@kataori/db/mysql')return {MysqlPoolClient:ExampleClient};throw new Error(name);},{},{log:value=>results.push(value)});
(async()=>{
 await run();assert.equal(queries,1);assert.equal(releases,1);assert.deepEqual(results,[{id:1,name:'Alice'}]);
 fail=true;await assert.rejects(run(),/readme query failed/);assert.equal(releases,2);
})().catch(error=>{console.error(error);process.exitCode=1;});
`,
    );
    execFileSync(process.execPath, [path.join(scratch, "readme.cjs")], {
      cwd: scratch,
      stdio: "pipe",
    });
    writeFileSync(
      path.join(scratch, "package.json"),
      JSON.stringify({ type: "module" }),
    );
    // Exercise the declaration files with wide selections in both module formats.
    const wideFields = Array.from({ length: 64 }, (_, i) => `field${i}`);
    const names = wideFields.map((name) => JSON.stringify(name));
    writeFileSync(
      path.join(scratch, "types.ts"),
      `
import {EntityBuilder,gql,createKataori,createQueryRunner,entityFromTable,globalId,type ErrorCode} from '@kataori/entity';
import {errorCode} from '@kataori/entity/errorCode';
const forbidden: 'FORBIDDEN' = errorCode.FORBIDDEN;
const invalidInput: ErrorCode = errorCode.BAD_USER_INPUT;
import {column,table} from '@kataori/db/schema';
import {generateMigration,defineMigrationConfig,type MigrationConfig} from '@kataori/migration';
export const records=table('records',{id:column.bigint(),name:column.varchar(30),small:column.smallint(),tiny:column.tinyint()},{primaryKey:['id']});
export const linked=table('linked',{recordId:column.bigint()},{foreignKeys:{linked_record:{columns:['recordId'],references:{table:records.name,columns:['id']},onDelete:'CASCADE'}}});
// @ts-expect-error local foreign key columns must exist
table('invalid',{id:column.integer()},{foreignKeys:{bad:{columns:['missing'],references:{table:'records',columns:['id']}}}});
const stage = column.enum('stage',['new','ready']);
const native=table('native',{id:column.integer(),stage,tags:column.array(column.text()),data:column.jsonb(),at:column.timestamptz()},{primaryKey:['id']});
const Native=entityFromTable('Native',native,['stage','tags','data','at']).build();
const nativeRow:Promise<{stage:'new'|'ready';tags:string[];data:import('@kataori/db/schema').JsonValue;at:string}>=createQueryRunner({Native})('Native').fetchOneOrThrow({target:['stage','tags','data','at']});
// @ts-expect-error defaults must be a declared enum label
stage.default('other');
export const uuidValue:string=column.uuidv4().generate();
export const RecordID=gql.globalId("Record","record");
const scalarApp=createKataori({entities:{},types:[RecordID]}).query("echo",{
 type:gql.type(RecordID),args:{id:gql.type(RecordID)},resolve:({args})=>args.id.toUpperCase(),
});
export const encoded:string=globalId.encode('record',uuidValue);
export const decoded:string=globalId.decode(encoded,'record');
export const RecordEntity=entityFromTable('Record',records,['id','name']).defaultSelection(['id','name']).build();
const OrderID = gql.bigintId("Order", "ord");
const Order = entityFromTable("Order", records, ["id"]).globalId("id", OrderID).defaultSelection(["id"]).build();
createKataori({ entities: { Order }, types: [OrderID] }).query("order", {
  args: { id: gql.type(OrderID) }, type: gql.type("Order", false, true),
  resolve: ({ params, runner }) => runner("Order").findById(params.id),
});
export const ManualRecord=new EntityBuilder('ManualRecord','records','id')
 .primaryKey({id:{column:records.columns.id,parse:OrderID.decode}})
 .addColumn('name',gql.type('String'),String).defaultSelection(['name']).build();
const manualRecords=createQueryRunner({ManualRecord})('ManualRecord');
void manualRecords.findByIds(['ord_9007199254740993']);
 // @ts-expect-error The adapter accepts strings.
void manualRecords.findById(1n);
export const config:MigrationConfig=defineMigrationConfig({dialect:'mysql',tables:[records],outDir:'migrations'});
export const plan=generateMigration(config);
// @ts-expect-error unsupported dialect
defineMigrationConfig({dialect:'sqlite',tables:[]});
const typed=createKataori({entities:{Record:RecordEntity},client:{rawQuery:async()=>[],rawCommand:async()=>({insertId:0,affectedRows:0,changedRows:0})}});
const batch:Promise<({name:string}|null)[]>=typed.runner('Record').findByIds(['1','2'],{target:['name']});void batch;
// @ts-expect-error Record IDs are strings.
void typed.runner('Record').findByIds([2]);
const exact:Promise<{id:string;name:string}|null>=typed.runner('Record').findById('1');void exact;
// @ts-expect-error bigint primary keys are strings
void typed.runner('Record').findById(1);
import {QExpr as qe} from '@kataori/db';
const keys=[qe.field('p','tenant'),qe.field('p','id')] as const;
qe.tupleCompare(keys, '>', [1, 2]);
qe.not(qe.tupleIn(keys, [[1, 2]]));
// @ts-expect-error A value is required for each column in the composite key.
qe.tupleIn(keys, [[1]]);
const wideTable=table('wide',{${wideFields.map((name) => `${name}:column.integer()`).join(",")},hidden:column.integer()},{primaryKey:['field0']});
const Wide=entityFromTable('Wide',wideTable,[${names.join(",")},'hidden']).build();
const Parent=new EntityBuilder('Parent','parents','id').addEntityField('children',Wide,{array:true,
  condition:(p,c)=>qe.eq(qe.field(p,'id'),qe.field(c,'field0'))}).build();
const parents=createQueryRunner({Parent,Wide})('Parent');
void parents.count({where:({some})=>some('children',({field})=>qe.nullSafeEq(field('field0'),qe.value(1)))});
// @ts-expect-error relation predicates require a relation on the current entity.
void parents.count({where:({none})=>none('missing')});
// @ts-expect-error Wide has no relation named children.
void parents.count({where:({some})=>some('children',({none})=>none('children'))});
const parentApp=createKataori({entities:{Parent,Wide}});
parentApp.entityQuery('withChildren',{entity:'Parent',query:()=>({where:({some})=>some('children')})});
// @ts-expect-error GraphQL queries also check relation names.
parentApp.entityQueryOne('missingRelation',{entity:'Parent',query:()=>({where:({none})=>none('missing')})});
void typed.runner('Record').count({where:({field})=>qe.isNull(field('small'))});
// @ts-expect-error Table-backed roots only accept real columns.
void typed.runner('Record').fetch({target:['id'],where:({field})=>qe.isNull(field('smal'))});
// @ts-expect-error The nested callback uses the child's physical schema.
void parents.count({where:({some})=>some('children',({field})=>qe.isNull(field('smal')))});
const totals=new EntityBuilder('Totals','totals','id').addEntityField('records',RecordEntity,{array:true,condition:(p,c)=>qe.eq(qe.field(p,'id'),qe.field(c,'id'))});
totals.addAggregateField('active',gql.type('Int'),{relation:'records',op:'count',where:({field})=>qe.isNotNull(field('small'))},Number);
// @ts-expect-error Aggregate filters also validate the child column.
totals.addAggregateField('bad',gql.type('Int'),{relation:'records',op:'count',where:({field})=>qe.isNotNull(field('smal'))},Number);
void typed.runner('Record').fetchCursorPage({target:['id'],orderBy:[{column:'small'}],limit:5});
// @ts-expect-error Only physical columns of Record are available to cursor ordering.
void typed.runner('Record').fetchCursorPage({target:['id'],orderBy:[{column:'smal'}],limit:5});
const Totals=totals.addAggregateField('numRecords',gql.type('Int'),{relation:'records',op:'count'},Number).build();
const summary=createQueryRunner({Totals,Record:RecordEntity})('Totals');
void summary.fetchCursorPage({target:['numRecords'],orderBy:[{field:'numRecords'}],limit:2,where:({aggregate})=>qe.gte(aggregate('numRecords'),qe.value(1))});
// @ts-expect-error A physical column is not an aggregate field.
void summary.count({where:({aggregate})=>qe.isNull(aggregate('id'))});
// @ts-expect-error The callback for Record can only reference aggregates defined on Record.
void summary.count({where:({some})=>some('records',({aggregate})=>qe.isNull(aggregate('numRecords')))});
const wideSelection=parents.select([{name:'children',fields:()=>[${names.join(",")}]}]);
const repeatedSelection=parents.select([${names.map((name) => `{name:'children',fields:()=>[${name}]}`).join(",")}]);
type WideResult={children:Record<${names.join(" | ")},number>[]};
async function verifySelections(){
  const wide=await parents.fetchOneOrThrow({target:wideSelection});
  const repeated=await parents.fetchOneOrThrow({target:repeatedSelection});
  const results:WideResult[]=[wide,repeated];
  // @ts-expect-error unselected child fields are absent even in a wide projection
  wide.children[0].hidden;
  // @ts-expect-error merging repeated selections preserves omitted fields
  repeated.children[0].hidden;
  return results;
}
import {MysqlPoolClient} from '@kataori/db/mysql';
import {PostgresClient} from '@kataori/db/postgres';
export const User=new EntityBuilder('User','users','id').addColumn('id',gql.type('Int'),Number).write({update:(data:{name:string})=>data}).defaultSelection(['id']).build();
const client=new MysqlPoolClient({database:'app'});
const postgres=new PostgresClient({database:'app'});
export const migrationConnection=defineMigrationConfig({...config,connect:()=>new PostgresClient({database:'app'})});
const app=createKataori({entities:{User},client});
const pgApp=createKataori({entities:{User},client:postgres});
const result: Promise<{id:number}|null>=app.runner('User').findById(1);
void result; void pgApp;
const update: import('@kataori/entity').UpdateArgs<{User:typeof User},'User'> = {data:{id:1,name:'A'}};
const key: import('@kataori/entity').EntityPrimaryKeyData<typeof User> = {id:1};
void key;
void app.runner('User').update(update);
const projection: import('@kataori/entity').UpdateReturningArgs<{User:typeof User},'User',readonly ['id']> = {data:{id:1,name:'A'},returning:['id']};
const returned: Promise<{id:number}|null> = app.runner('User').update(projection);
const checked: Promise<{id:number}> = app.runner('User').updateOrThrow(projection);
const command: Promise<import('@kataori/db').CommandResponse> = app.runner('User').updateOrThrow(update);
void returned; void checked; void command;
// @ts-expect-error invalid returning cannot fall through to CommandResponse overload
app.runner('User').update({data:{id:1,name:'A'},returning:['unknown']});
// @ts-expect-error checked updates require primary keys
app.runner('User').updateOrThrow({data:{name:'A'}});
const conditional: import('@kataori/entity').UpdateWhereArgs<{User:typeof User},'User'> = {data:{name:'B'},where:({field})=>qe.eq(field('id'),qe.value(1))};
void app.runner('User').updateWhere(conditional);
// @ts-expect-error published update requires a primary key
app.runner('User').update({data:{name:'A'}});
// @ts-expect-error published update key type is numeric
app.runner('User').update({data:{id:'1',name:'A'}});
// @ts-expect-error published updateWhere requires a predicate
app.runner('User').updateWhere({data:{name:'A'}});
// @ts-expect-error public primary key type is retained
app.runner('User').findById('1');
// @ts-expect-error unknown fields remain rejected
app.runner('User').fetch({target:['missing']});
`,
    );
    writeFileSync(
      path.join(scratch, "types.cts"),
      readFileSync(path.join(scratch, "types.ts")),
    );
    for (const extension of ["mts", "cts"]) {
      copyFileSync(
        path.join(root, "test/package/fixtures/graphql-peer.ts"),
        path.join(scratch, "peer." + extension),
      );
    }
    writeFileSync(
      path.join(scratch, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          skipLibCheck: false,
          declaration: true,
          outDir: "build",
          types: ["node"],
        },
        include: ["types.ts", "types.cts", "peer.mts", "peer.cts"],
      }),
    );
    execFileSync(
      process.execPath,
      [
        path.join(root, "node_modules/typescript/bin/tsc"),
        "--project",
        path.join(scratch, "tsconfig.json"),
      ],
      { cwd: scratch, stdio: "inherit" },
    );
    for (const extension of ["mjs", "cjs"]) {
      execFileSync(
        process.execPath,
        ["build/peer." + extension, String(major)],
        { cwd: scratch, stdio: "inherit" },
      );
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
