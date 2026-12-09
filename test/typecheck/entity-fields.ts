import { QExpr } from "@kataori/db";
import { EntityBuilder } from "../../packages/entity/src/builder/EntityBuilder.js";
import { GQLBuilder } from "../../packages/entity/src/builder/GQLBuilder.js";
import { gql } from "../../packages/entity/src/builder/gql.js";
import { createQueryRunner } from "../../packages/entity/src/runner/QueryRunner.js";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
function exact<A, B>(..._check: Equal<A, B> extends true ? [] : [never]) {}
const condition = (p: string, c: string) =>
  QExpr.eq(QExpr.field(p, "id"), QExpr.field(c, "parent_id"));

/** Compile-only positive and negative checks; no database calls are executed. */
export async function entityFieldTypeChecks() {
  const User = new EntityBuilder("User", "users", "id")
    .addField("name", gql.type("String"), "name", ([name]) => String(name))
    .addField("age", gql.type("Int"), "age", ([age]) => Number(age))
    .addEntityField("manager", "User", { condition })
    .build();
  const Team = new EntityBuilder("Team", "teams", "id")
    .addEntityField("owner", User, { condition })
    .addEntityField("members", User, { condition, array: true })
    .build();
  const registry = new GQLBuilder().addEntity(Team, User).entities;
  const runner = createQueryRunner(registry);
  const result = await runner("Team").fetch({
    target: [
      { name: "owner", fields: () => ["name"] },
      {
        name: "members",
        fields: () => ["age", { name: "manager", fields: () => ["name"] }],
      },
    ],
  });
  exact<
    typeof result,
    {
      owner: { name: string } | null;
      members: { age: number; manager: { name: string } | null }[];
    }[]
  >();
  // @ts-expect-error unselected child fields are not returned
  result[0].owner?.age;
  // @ts-expect-error single child can be null
  result[0].owner.name;
  // @ts-expect-error entity fields require a nested selection
  runner("Team").fetch({ target: ["owner"] });
  runner("Team").fetch({
    // @ts-expect-error child field must exist in User
    target: [{ name: "owner", fields: () => ["missing"] }],
  });
  // @ts-expect-error the child must be explicitly registered
  createQueryRunner({ Team });
  new EntityBuilder("Invalid", "invalid", "id").addEntityField(
    "user",
    User,
    // @ts-expect-error JOIN condition is required
    {},
  );

  const optional: { condition: typeof condition; array?: true } = { condition };
  const Maybe = new EntityBuilder("Maybe", "maybe", "id")
    .addEntityField(
      "conditional",
      User,
      Math.random() > 0.5 ? { condition } : { condition, array: true },
    )
    .addEntityField("optional", User, optional)
    .addEntityField("dynamic", User, { condition, array: Math.random() > 0.5 })
    .addEntityField("single", User, { condition, array: false })
    .addEntityField("defaulted", User, { condition, array: undefined })
    .build();
  const maybe = await createQueryRunner({ Maybe, User })("Maybe").fetch({
    target: [
      { name: "conditional", fields: () => ["name"] },
      { name: "optional", fields: () => ["name"] },
      { name: "dynamic", fields: () => ["name"] },
      { name: "single", fields: () => ["name"] },
      { name: "defaulted", fields: () => ["name"] },
    ],
  });
  exact<
    typeof maybe,
    {
      conditional: { name: string } | { name: string }[] | null;
      optional: { name: string } | { name: string }[] | null;
      dynamic: { name: string } | { name: string }[] | null;
      single: { name: string } | null;
      defaulted: { name: string } | null;
    }[]
  >();
}

export async function mergedEntitySelectionChecks() {
  const User = new EntityBuilder("User", "users", "id")
    .addField("name", gql.type("String"), "name", ([v]) => String(v))
    .addField("age", gql.type("Int"), "age", ([v]) => Number(v))
    .addEntityField("manager", "User", { condition })
    .build();
  const Post = new EntityBuilder("Post", "posts", "id")
    .addEntityField("author", User, { condition })
    .build();
  const result = await createQueryRunner({ User, Post })("Post").fetch({
    target: [
      {
        name: "author",
        fields: () => ["name", { name: "manager", fields: () => ["name"] }],
      },
      {
        name: "author",
        fields: () => ["age", { name: "manager", fields: () => ["age"] }],
      },
    ],
  });
  exact<
    typeof result,
    {
      author: {
        name: string;
        age: number;
        manager: { name: string; age: number } | null;
      } | null;
    }[]
  >();
}
