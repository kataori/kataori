import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

for (const mode of ["module", "commonjs", "mixed"] as const) {
  test(`published nested writes reuse transactions across entry points (${mode})`, () => {
    const load =
      mode === "commonjs"
        ? 'const {EntityBuilder,gql,createQueryRunner}=require("@kataori/entity"); const {QExpr:qe}=require("@kataori/db"); const {MysqlClient}=require("@kataori/db/mysql");'
        : 'import {EntityBuilder,gql,createQueryRunner} from "@kataori/entity"; import {QExpr as qe} from "@kataori/db"; ' +
          (mode === "mixed"
            ? 'import {createRequire} from "node:module"; const {MysqlClient}=createRequire(import.meta.url)("@kataori/db/mysql");'
            : 'import {MysqlClient} from "@kataori/db/mysql";');
    const script =
      load +
      `
    (async()=>{
      const Child=new EntityBuilder("Child","children","id").write({create:data=>{if(data.label==="fail")throw new Error("mapper failure");return {label:data.label};}}).addColumn("id",gql.type("Int"),Number).build();
      const Parent=new EntityBuilder("Parent","parents","id").write({create:data=>({label:data.label})}).addColumn("id",gql.type("Int"),Number)
        .addEntityField("child",Child,{condition:(a,b)=>qe.eq(qe.field(a,"id"),qe.field(b,"parent_id")),write:{owner:"child",columns:{id:"parent_id"}}}).build();
      let starts=0,commits=0,rollbacks=0;const statements=[];
      const client=new MysqlClient({});
      client.transaction=async()=>{starts++;return {
        sql:client.sql,dialect:client.dialect,
        rawQuery:async(sql)=>{statements.push(sql);return sql.includes("FROM "+client.sql.escapeId("children"))?[{id:2,parent_id:1,label:"C"}]:[{id:1,label:"P"}];},
        rawCommand:async(sql)=>{statements.push(sql);return {affectedRows:1,changedRows:0,insertId:sql.includes(client.sql.escapeId("children"))?2:1};},
        commit:async()=>{commits++;},rollback:async()=>{rollbacks++;},discard:async()=>{},
      };};
      const runner=createQueryRunner({Parent,Child},{client});
      const args={data:{label:"P"},relations:{child:{create:{data:{label:"C"}}}}};
      await runner("Parent").create(args);
      await client.withTransaction(tx=>runner("Parent").withClient(tx).create(args));
      if(starts!==2||commits!==2||rollbacks!==0)throw new Error("Transaction was nested or not reused");
      let failed=false;
      try{await client.withTransaction(async tx=>{await runner("Parent").withClient(tx).create({...args,relations:{child:{create:{data:{label:"fail"}}}}}).catch(()=>{});});}
      catch(error){failed=error.message==="mapper failure";}
      if(!failed||commits!==2||rollbacks!==1)throw new Error("Caught nested failure committed");
      if(!statements.some(sql=>sql.startsWith("INSERT INTO "+client.sql.escapeId("children"))&&sql.includes("parent_id")))throw new Error("Child FK missing");
      process.stdout.write("ok");
    })().catch(error=>{console.error(error);process.exitCode=1;});`;
    const output = execFileSync(
      process.execPath,
      [
        "--input-type=" + (mode === "commonjs" ? "commonjs" : "module"),
        "-e",
        script,
      ],
      { encoding: "utf8", timeout: 30000 },
    );
    assert.equal(output, "ok");
  });
}
