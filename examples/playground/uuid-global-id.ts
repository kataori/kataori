import { column, table } from "@kataori/db/schema";
import { createKataori, entityFromTable, globalId, gql } from "@kataori/entity";
import { graphql } from "graphql";

const users = table(
  "users",
  { id: column.uuidv7(), name: column.varchar(100) },
  { primaryKey: ["id"] },
);
const User = entityFromTable("User", users, ["id", "name"])
  .globalId("id", gql.globalId("User", "user"))
  .build();
const rawId = users.columns.id.generate();
const app = createKataori({ entities: { User } }).query("user", {
  type: gql.type("User"),
  resolve: () => ({ id: rawId, name: "Alice" }),
});
const result = await graphql({
  schema: app.build().schema,
  source: "{ user { id name } }",
  contextValue: {},
});
if (result.errors) throw result.errors[0];
console.log("UUID v4:", column.uuidv4().generate());
console.log("UUID v7 (DB/runner):", rawId);
console.log("GraphQL:", result.data);
console.log("Same UUID as Post:", globalId.encode("post", rawId));
console.log(
  "Decoded User ID:",
  globalId.decode(globalId.encode("user", rawId), "user"),
);
