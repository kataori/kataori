import { QExpr } from "@kataori/db";
import { vi } from "vitest";
import { EntityBuilder } from "./EntityBuilder.js";
import { gql } from "./gql.js";

const condition = (parent: string, child: string) =>
  QExpr.eq(QExpr.field(parent, "id"), QExpr.field(child, "user_id"));

test("built entities are independent of later builder changes and constructor input", () => {
  const ids = ["id"];
  const type: { name: string; array: boolean; nullable: boolean } =
    gql.type("Int");
  const builder = new EntityBuilder("User", "users", ids).addField(
    "id",
    type,
    () => ["id"],
  );
  const first = builder.build();
  ids.push("other");
  type.nullable = true;
  builder.addField("name", gql.type("String"), () => ["name"]);
  expect(Object.keys(first.fields)).toEqual(["id"]);
  expect(first.idColumns).toEqual(["id"]);
  expect(first.fields.id.type.nullable).toBe(false);
  first.idColumns.push("external");
  first.fields.id.type.name = "String";
  first.fields.id.name = "changed";
  expect(builder.build().idColumns).toEqual(["id"]);
  expect(builder.build().fields.id).toMatchObject({
    name: "id",
    type: { name: "Int" },
  });
});

test.each(["constructor", "toString", "__proto__"])(
  "accepts %s as an own field name and rejects real duplicates",
  (name) => {
    const builder = new EntityBuilder("User", "users", "id").addField(
      name,
      gql.type("String"),
      () => [name],
    );
    expect(Object.hasOwn(builder.build().fields, name)).toBe(true);
    expect(() =>
      builder.addField(name, gql.type("String"), () => [name]),
    ).toThrow("already exists");
  },
);

test("rejects relation output names that would overwrite fields or other relations", () => {
  const builder = new EntityBuilder("User", "users", "id")
    .addField("id", gql.type("Int"), () => ["id"])
    .addRelation("authoredPosts", "posts", "Post", condition, true);
  expect(() =>
    builder.addRelation("another", "posts", "Post", condition, true),
  ).toThrow("already exists");
  expect(() =>
    builder.addRelation("owner", "id", "User", condition, false),
  ).toThrow("already exists");
  expect(() =>
    builder.addField("posts", gql.type("String"), () => ["posts"]),
  ).toThrow("already exists");
});

test("supports same-name, renamed, and multiple columns without callbacks", () => {
  const entity = new EntityBuilder("User", "users", ["user_id"] as const)
    .addField("id", gql.type("ID"), "user_id")
    .addField("name", gql.type("String"))
    .addField(
      "fullName",
      gql.type("String"),
      ["first", "last"] as const,
      ([first, last]) => `${first} ${last}`,
    )
    .build();
  expect(entity.fields.id.columns({}, "u")).toEqual(["user_id"]);
  expect(entity.fields.name.columns({}, "u")).toEqual(["name"]);
  expect(entity.fields.fullName.columns({}, "u")).toEqual(["first", "last"]);
  expect(entity.fields.fullName.resolver(["Alice", "Smith"])).toBe(
    "Alice Smith",
  );
  expect(entity.fields.id.resolver([42])).toBe(42);
});

test("preserves lazy context/alias callbacks, SQL expressions and relation fields", () => {
  const relation = { name: "posts", fields: () => ["title"] };
  const columns = vi.fn(
    (context: unknown, alias: string) =>
      [
        QExpr.fn("UPPER", [QExpr.field(alias, String(context))]),
        QExpr.raw("7"),
        relation,
      ] as const,
  );
  const field = new EntityBuilder("User", "users", "id")
    .addField("computed", gql.type("String"), columns, (args) => args.join(":"))
    .build().fields.computed;
  expect(columns).not.toHaveBeenCalled();
  expect(field.columns("name", "u")).toEqual([
    QExpr.fn("UPPER", [QExpr.field("u", "name")]),
    QExpr.raw("7"),
    relation,
  ]);
  expect(columns).toHaveBeenCalledWith("name", "u");
  expect(field.resolver(["ALICE", 7, "Post"])).toBe("ALICE:7:Post");
});

test("copies static column lists on input and on each read", () => {
  const columns = ["first", "last"];
  const field = new EntityBuilder("User", "users", "id")
    .addField("name", gql.type("String"), columns)
    .build().fields.name;
  columns.push("external");
  field.columns({}, "u").push("returned");
  expect(field.columns({}, "u")).toEqual(["first", "last"]);
});

test.each([true, false])(
  "object relations preserve the positional API shape (array=%s)",
  (array) => {
    const builder = () =>
      new EntityBuilder("User", "users", "id").addField("id", gql.type("Int"));
    const modern = builder()
      .addRelation("posts", { childEntity: "Post", condition, array })
      .build();
    const legacy = builder()
      .addRelation("posts", "posts", "Post", condition, array)
      .build();
    expect(modern.relations).toEqual(legacy.relations);
    expect(modern.relations.posts.condition("u", "p", {})).toEqual(
      condition("u", "p"),
    );
  },
);

test("relation options and built relations cannot mutate the builder", () => {
  const options = {
    fieldName: "posts",
    childEntity: "Post",
    condition,
    array: true,
  };
  const builder = new EntityBuilder("User", "users", "id")
    .addField("id", gql.type("Int"))
    .addRelation("authored", options);
  const first = builder.build();
  options.fieldName = "changed";
  first.relations.authored.childEntity = "Changed";
  builder.addRelation("editor", {
    childEntity: "User",
    condition,
    array: false,
  });
  expect(Object.keys(first.relations)).toEqual(["authored"]);
  expect(builder.build().relations.authored).toMatchObject({
    fieldName: "posts",
    childEntity: "Post",
  });
});

test.each(["constructor", "toString", "__proto__"])(
  "supports own relation name %s",
  (name) => {
    const builder = new EntityBuilder("User", "users", "id")
      .addField("id", gql.type("Int"))
      .addRelation(name, { childEntity: "Post", condition, array: true });
    expect(Object.hasOwn(builder.build().relations, name)).toBe(true);
    expect(() =>
      builder.addRelation(name, {
        childEntity: "Post",
        condition,
        array: true,
      }),
    ).toThrow("already exists");
  },
);

test("rejects name collisions in both relation APIs before registering a definition", () => {
  const builder = new EntityBuilder("User", "users", "id").addField(
    "id",
    gql.type("Int"),
  );
  expect(() =>
    builder.addRelation("invalid", {
      fieldName: "id",
      childEntity: "Post",
      condition,
      array: true,
    }),
  ).toThrow("already exists");
  expect(builder.build().relations).toEqual({});
  builder.addRelation("authored", {
    fieldName: "posts",
    childEntity: "Post",
    condition,
    array: true,
  });
  expect(() =>
    builder.addRelation("posts", "other", "Post", condition, true),
  ).toThrow("already exists");
  expect(() => builder.addField("authored", gql.type("String"))).toThrow(
    "already exists",
  );
});

test("retains validation for empty identity columns and fields", () => {
  expect(() =>
    new EntityBuilder("User", "users", [])
      .addField("name", gql.type("String"))
      .build(),
  ).toThrow("identColumn required");
  expect(() => new EntityBuilder("User", "users", "id").build()).toThrow(
    "fields is empty",
  );
});

test("entity fields accept definitions or names, default to one, and support entity-only objects", () => {
  const Child = new EntityBuilder("Child", "children", "id")
    .addField("name", gql.type("String"))
    .build();
  const options = { condition, array: true };
  const builder = new EntityBuilder("Parent", "parents", "id")
    .addEntityField("child", Child, { condition })
    .addEntityField("children", "Child", options);
  const first = builder.build();
  expect(first.relations.child).toEqual({
    name: "child",
    fieldName: "child",
    childEntity: "Child",
    condition,
    array: false,
    entityField: true,
  });
  expect(first.relations.children.array).toBe(true);
  options.array = false;
  first.relations.children.array = false;
  first.relations.child.entityField = undefined;
  expect(builder.build().relations.children.array).toBe(true);
  expect(builder.build().relations.child.entityField).toBe(true);
  expect(() => builder.addField("child", gql.type("String"))).toThrow(
    "already exists",
  );
  expect(() => builder.addEntityField("child", Child, { condition })).toThrow(
    "already exists",
  );
  expect(() =>
    builder.addRelation("other", {
      childEntity: "Child",
      fieldName: "children",
      condition,
      array: false,
    }),
  ).toThrow("already exists");
});
