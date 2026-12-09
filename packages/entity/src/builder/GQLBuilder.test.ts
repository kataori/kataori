import { QExpr } from "@kataori/db";
import { buildSchema, isObjectType } from "graphql";
import { EntityBuilder } from "./EntityBuilder.js";
import { GQLBuilder } from "./GQLBuilder.js";
import { gql } from "./gql.js";

const condition = (p: string, c: string) =>
  QExpr.eq(QExpr.field(p, "id"), QExpr.field(c, "owner_id"));
const User = new EntityBuilder("User", "users", "id")
  .addField("name", gql.type("String"))
  .addEntityField("posts", "Post", { condition, array: true })
  .addEntityField("manager", "User", { condition })
  .build();
const Post = new EntityBuilder("Post", "posts", "id")
  .addEntityField("author", User, { condition })
  .addRelation("internal", { childEntity: "User", condition, array: false })
  .build();

test.each([true, false])(
  "emits entity fields with self and mutual references in either order (%s)",
  (reverse) => {
    const builder = new GQLBuilder().addEntity(
      ...(reverse ? [Post, User] : [User, Post]),
    );
    const schema = buildSchema(
      `${builder.toString()}\ntype Query { post: Post }`,
    );
    const user = schema.getType("User");
    const post = schema.getType("Post");
    if (!isObjectType(user) || !isObjectType(post))
      throw new Error("Missing object types");
    expect(String(user.getFields().posts.type)).toBe("[Post!]!");
    expect(String(user.getFields().manager.type)).toBe("User");
    expect(String(post.getFields().author.type)).toBe("User");
    expect(post.getFields().internal).toBeUndefined();
  },
);

test("rejects unregistered children without changing the registry and allows retry", () => {
  const builder = new GQLBuilder();
  expect(() => builder.addEntity(Post)).toThrow("entity: User not exists");
  expect(Object.keys(builder.entities)).toEqual([]);
  expect(Object.keys(builder.types)).toEqual([]);
  expect(() => builder.addEntity(Post, User)).not.toThrow();
});

test("validates duplicate entities and invalid field types before registering any entity", () => {
  const builder = new GQLBuilder();
  const Good = new EntityBuilder("Good", "good", "id")
    .addField("id", gql.type("Int"))
    .build();
  const Bad = new EntityBuilder("Bad", "bad", "id")
    .addField("value", gql.type("Missing"))
    .build();
  expect(() => builder.addEntity(Good, Good)).toThrow(
    "entity: Good already exists",
  );
  expect(() => builder.addEntity(Good, Bad)).toThrow(
    "type: Missing not exists",
  );
  expect(Object.keys(builder.entities)).toEqual([]);
  expect(Object.keys(builder.types)).toEqual([]);
  builder.addEntity(Good);
  expect(() => builder.addEntity(Good)).toThrow("already exists");
  expect(Object.keys(builder.entities)).toEqual(["Good"]);
});

test("supports a child registered earlier and retains GraphQL type collision validation", () => {
  const Child = new EntityBuilder("Child", "children", "id")
    .addField("id", gql.type("Int"))
    .build();
  const Parent = new EntityBuilder("Parent", "parents", "id")
    .addEntityField("child", Child, { condition })
    .build();
  const builder = new GQLBuilder().addEntity(Child).addEntity(Parent);
  expect(builder.toString()).toContain("child: Child");
  const conflict = new GQLBuilder().addType({
    type: "enum",
    name: "Parent",
    values: ["A"],
  });
  expect(() => conflict.addEntity(Child, Parent)).toThrow(
    "type: Parent already exits",
  );
  expect(Object.keys(conflict.entities)).toEqual([]);
  expect(Object.keys(conflict.types)).toEqual(["Parent"]);
});

test("emits executable queries, mutations, empty argument objects and unions", async () => {
  const { graphql } = await import("graphql");
  const schema = new GQLBuilder()
    .addEntity(User, Post)
    .addType({
      name: "SearchResult",
      type: "union",
      types: [gql.type("User"), gql.type("Post")],
    })
    .addQuery("search", gql.type("SearchResult"), {})
    .addQuery("user", gql.type("User"), { name: gql.type("String") })
    .addMutation("rename", gql.type("User"), { name: gql.type("String") });
  const built = buildSchema(schema.toString());
  const result = await graphql({
    schema: built,
    source: '{ search { ... on User { name } } user(name: "Bob") { name } }',
    rootValue: {
      search: () => ({ __typename: "User", name: "Alice" }),
      user: ({ name }: { name: string }) => ({ name }),
    },
  });
  expect(result.errors).toBeUndefined();
  expect(result.data).toEqual({
    search: { name: "Alice" },
    user: { name: "Bob" },
  });
  const mutation = await graphql({
    schema: built,
    source: 'mutation { rename(name: "Carol") { name } }',
    rootValue: { rename: ({ name }: { name: string }) => ({ name }) },
  });
  expect(mutation.errors).toBeUndefined();
  expect(mutation.data).toEqual({ rename: { name: "Carol" } });
});

test("supports custom numeric scalar declarations and own query names", () => {
  const schema = new GQLBuilder()
    .addType({ name: "Decimal", type: "scalar" })
    .addQuery("constructor", gql.type("Decimal"))
    .addMutation("toString", gql.type("String"));
  expect(() => buildSchema(schema.toString())).not.toThrow();
  expect(() => schema.addQuery("constructor", gql.type("Decimal"))).toThrow(
    "already exists",
  );
});
