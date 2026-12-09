import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

for (const mode of ["module", "commonjs"] as const) {
  test(`published v2 API works with an injected client (${mode})`, () => {
    const load =
      mode === "module"
        ? 'import { EntityBuilder, EntityNotFoundError, GQLBuilder, createQueryRunner, createKataori, fieldInput, gql } from "@kataori/entity"; import { graphql, GraphQLScalarType } from "graphql"; import { QExpr as qe } from "@kataori/db";'
        : 'const { EntityBuilder, EntityNotFoundError, GQLBuilder, createQueryRunner, createKataori, fieldInput, gql } = require("@kataori/entity"); const { graphql, GraphQLScalarType } = require("graphql"); const { QExpr: qe } = require("@kataori/db");';
    const script =
      load +
      `
      (async()=>{
        const ctx = {tenantId:7};
        const parse = value => { if(!value || typeof value.tenantId !== "number")throw new Error("tenant required");return value; };
        class Money { constructor(amount) { this.amount=amount; } }
        const MoneyType=gql.defineType({name:"Money",type:"scalar"},value=>value instanceof Money);
        const schema=new GQLBuilder().addType(MoneyType);
        const User=new EntityBuilder("User","users","id")
          .write({create:data=>({name:data.name}),update:data=>({name:data.name})})
          .contextColumn("tenant","tenant_id",parse,ctx=>ctx.tenantId)
          .timestamps({now:()=>new Date("2026-01-01T00:00:00Z")})
          .softDelete()
          .addColumn("age",gql.type("Int"),Number)
          .addComputedField("money",schema.type("Money"),[fieldInput.column("age",String)],([value])=>new Money(value)).defaultSelection(["age","money"]).build();
        const writeSQL=[];
        const client={dialect:"postgres",rawCommand:async(sql)=>{writeSQL.push(sql);return {insertId:0,affectedRows:1,changedRows:1};},rawQuery:async(sql)=>{
          if(!sql.includes('"users"'))throw new Error(sql);
          if(!sql.includes('"deleted_at" IS NULL') || !sql.includes('"tenant_id"'))throw new Error("scope missing: "+sql);
          return [["42",1]];
        }};
        const runner=createQueryRunner(schema.addEntity(User).entities,{client,context:parse});
        if(await runner("User").count({ctx})!==42)throw new Error("count mismatch");
        if(await runner("User").exists({ctx})!==true)throw new Error("exists mismatch");
        const created=await runner("User").create({ctx,data:{name:"New"}});
        const updated=await runner("User").update({ctx,data:{id:1,name:"Renamed"}});
        await runner("User").updateWhere({ctx,data:{name:"Bulk"},where:({field})=>qe.eq(field("id"),qe.value(1))});
        if(!writeSQL[1].includes('"t0"."id" = 1'))throw new Error("primary key predicate missing");
        try { await runner("User").update({ctx,data:{name:"Missing key"}}); throw new Error("missing key accepted"); } catch(error){if(!error.message.includes("requires primary key"))throw error;}
        if(created.affectedRows!==1 || updated.affectedRows!==1 || !writeSQL[0].startsWith('INSERT INTO ') || !writeSQL[1].startsWith('UPDATE ') || !writeSQL[1].includes('"tenant_id"') || !writeSQL[1].includes('"deleted_at"'))throw new Error("write API failed");
        if(!writeSQL[0].includes("created_at") || !writeSQL[0].includes("updated_at") || writeSQL[1].includes("created_at") || !writeSQL[1].includes("updated_at"))throw new Error("Entity write settings missing");
        const found=await runner("User").findByIdOrThrow(1,{ctx});
        if(found.age!==42 || !(found.money instanceof Money))throw new Error("findById default failed");
        const target=runner("User").select(["age","money"]);
        const result=await runner("User").fetch({target,ctx,where:({ctx,field})=>qe.eq(field("tenant_id"),qe.value(ctx.tenantId))});
        const single=await runner.withClient(async()=>client)("User").fetchOneOrThrow({target,ctx});
        if(single.age!==42)throw new Error("single result mismatch");
        const unscoped=runner.withClient({...client,rawQuery:async(sql)=>{
          if(sql.includes('"deleted_at"') || sql.includes('"tenant_id"'))throw new Error("scope still applied: "+sql);
          return [["42",1]];
        }});
        await unscoped("User").fetch({target,ctx,scopes:false});
        await unscoped("User").fetchOne({target,ctx,scopes:false});
        await unscoped("User").fetchOneOrThrow({target,ctx,scopes:false});
        const withDeleted=runner.withClient({...client,rawQuery:async(sql)=>{
          if(sql.includes('"deleted_at"') || !sql.includes('"tenant_id"'))throw new Error("selective scope mismatch: "+sql);
          return [["42",1]];
        }});
        await withDeleted("User").fetch({target,ctx,scopes:{disable:["softDelete"]}});
        await withDeleted("User").fetchOne({target,ctx,scopes:{disable:["softDelete"]}});
        await withDeleted("User").fetchOneOrThrow({target,ctx,scopes:{disable:["softDelete"]}});
        await runner("User").fetch({target,ctx});
        const missing=runner.withClient({...client,rawQuery:async()=>[]});
        if(await missing("User").findById(1,{ctx})!==null)throw new Error("findById missing mismatch");
        try {await missing("User").findByIdOrThrow(1,{ctx});throw new Error("expected lookup error");} catch(error){if(!(error instanceof EntityNotFoundError))throw error;}
        if(await missing("User").exists({ctx})!==false)throw new Error("missing exists mismatch");
        if(await missing("User").fetchOne({target,ctx})!==null)throw new Error("missing result mismatch");
        try { await missing("User").fetchOneOrThrow({target,ctx}); throw new Error("expected not found"); }
        catch(error) { if(!(error instanceof EntityNotFoundError) || error.entity!=="User")throw error; }
        if(!(result[0].money instanceof Money))throw new Error("Custom scalar lost its runtime type");
        const app=createKataori({entities:{User},types:[MoneyType],client,context:parse,scalars:[new GraphQLScalarType({name:"Money",serialize:value=>value.amount})]})
          .entityQuery("users",{entity:"User"}).entityQueryOne("user",{entity:"User"});
        const response=await graphql({schema:app.build().schema,source:"{users{age money} user{age money}}",contextValue:ctx});
        if(response.errors)throw response.errors[0];
        if(JSON.stringify(response.data)!==JSON.stringify({users:[{age:42,money:"42"}],user:{age:42,money:"42"}}))throw new Error("GraphQL result mismatch");
        let writes=0;
        app.mutation("checked",{type:gql.type("Int"),args:{id:gql.type("ID")},
          decode:async(args)=>({id:Number(args.id)}),
          check:({params})=>Number.isSafeInteger(params.id),
          guards:[({ctx})=>ctx.tenantId>0, async({params,ctx})=>params.id===ctx.tenantId],
          resolve:({params})=>{writes++;return params.id;}});
        const checkedSchema=app.build().schema;
        const allowed=await graphql({schema:checkedSchema,source:'mutation{checked(id:"7")}',contextValue:ctx});
        const denied=await graphql({schema:checkedSchema,source:'mutation{checked(id:"8")}',contextValue:ctx});
        const invalid=await graphql({schema:checkedSchema,source:'mutation{checked(id:"invalid")}',contextValue:ctx});
        if(allowed.data?.checked!==7 || writes!==1 || denied.errors?.[0].extensions.code!=="FORBIDDEN" || invalid.errors?.[0].extensions.code!=="BAD_USER_INPUT")throw new Error("operation hooks failed");
        let commits=0;
        let rollbacks=0;
        const managed={...client,withTransaction:async(callback)=>{
          try { const result=await callback({...client}); commits++; return result; }
          catch(error) { rollbacks++; throw error; }
        }};
        const scoped=createKataori({entities:{User},types:[MoneyType],client:managed,context:parse});
        await scoped.run(ctx,async()=>{
          if(scoped.getContext().tenantId!==7)throw new Error("ALS context missing");
          await scoped.transaction(async tx=>{
            if(await scoped.getClient()!==tx)throw new Error("ALS transaction missing");
            const updated=await scoped.runner("User").updateOrThrow({data:{id:1,name:"Returned"},returning:["age"]});
            if(updated.age!==42)throw new Error("published returning failed");
            await scoped.runner("User").updateOrThrow({data:{id:1,name:"Returned"}});
            if(await scoped.runner("User").count({})!==42)throw new Error("ALS runner failed");
            if(await scoped.getClient(client)!==client)throw new Error("explicit client lost");
            await scoped.runner.withClient(client)("User").exists({});
            try { await scoped.transaction(async()=>{}, {client:managed}); throw new Error("nested allowed"); }
            catch(error) { if(!error.message.includes("Nested transactions"))throw error; }
          });
          try { await scoped.transaction(async()=>{throw new Error("rollback");}); }
          catch(error) { if(error.message!=="rollback")throw error; }
        });
        if(commits!==1 || rollbacks!==1)throw new Error("ALS transaction lifecycle mismatch");
        try { scoped.getContext(); throw new Error("context leaked"); }
        catch(error) { if(!error.message.includes("No execution context"))throw error; }
        process.stdout.write(JSON.stringify(result));
      })().catch((error)=>{console.error(error);process.exitCode=1;});
    `;
    const result = execFileSync(
      process.execPath,
      ["--input-type=" + mode, "-e", script],
      { cwd: process.cwd(), encoding: "utf8", timeout: 30000 },
    );
    assert.deepEqual(JSON.parse(result), [
      { age: 42, money: { amount: "42" } },
    ]);
  });
}
