import { QExpr as qe } from "@kataori/db";
import { EntityBuilder, fieldInput, gql } from "@kataori/entity";
import { parseContext } from "./context.js";

export const Post = new EntityBuilder("Post", "posts", "id")
  .write({
    create: (data: { id: number; title: string }) => {
      if (!Number.isSafeInteger(data.id) || data.id <= 0 || !data.title.trim())
        throw new Error("idとtitleが必要です");
      return { id: data.id, title: data.title.trim() };
    },
    update: (data: { title: string }) => {
      if (!data.title.trim()) throw new Error("titleが必要です");
      return { title: data.title.trim() };
    },
  })
  .contextColumn("tenant", "tenant_id", parseContext, (ctx) => ctx.tenantId)
  .timestamps()
  .softDelete()
  .addColumn("id", gql.type("ID"), Number)
  .addColumn("title", gql.type("String"), String)
  // Refer to User by name because User and Post reference each other.
  // This field returns a single entity, or null if there is no related row.
  .addEntityField("author", "User", {
    write: { owner: "parent", columns: { user_id: "id" } },
    array: false,
    condition: (post, user) =>
      qe.eq(qe.field(post, "user_id"), qe.field(user, "id")),
  })
  .defaultSelection(["id", "title", { name: "author", fields: ["id", "name"] }])
  .build();

export const User = new EntityBuilder("User", "users", "id")
  .write({
    create: (data: { id: number; name: string }) => {
      if (!Number.isSafeInteger(data.id) || data.id <= 0 || !data.name.trim())
        throw new Error("idとnameが必要です");
      return { id: data.id, name: data.name.trim() };
    },
    update: (data: { name: string }) => {
      if (!data.name.trim()) throw new Error("nameが必要です");
      return { name: data.name.trim() };
    },
  })
  .contextColumn("tenant", "tenant_id", parseContext, (ctx) => ctx.tenantId)
  .timestamps()
  .softDelete()
  .addColumn("id", gql.type("ID"), Number)
  .addColumn("name", gql.type("String"), String)
  .addComputedField(
    "greeting",
    gql.type("String"),
    [fieldInput.column("name", String)],
    ([name]) => `Hello, ${name}!`,
  )
  // This field returns an array of related entities.
  .addEntityField("posts", Post, {
    write: { owner: "child", columns: { id: "user_id" } },
    array: true,
    condition: (user, post) =>
      qe.eq(qe.field(user, "id"), qe.field(post, "user_id")),
  })
  .addRelatedField(
    "postCount",
    gql.type("Int"),
    "posts",
    Post,
    ["id"],
    (posts) => posts.length,
  )
  .defaultSelection(["id", "name", { name: "posts", fields: ["id", "title"] }])
  .build();

export const entities = { User, Post };
