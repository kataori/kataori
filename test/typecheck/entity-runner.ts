import { QExpr as qe } from "@kataori/db";
import { EntityBuilder } from "../../packages/entity/src/builder/EntityBuilder.js";
import { GQLBuilder } from "../../packages/entity/src/builder/GQLBuilder.js";
import { gql } from "../../packages/entity/src/builder/gql.js";
import { createQueryRunner } from "../../packages/entity/src/runner/QueryRunner.js";
import type {
  EntitySelection,
  SelectedEntity,
} from "../../packages/entity/src/typedEntity.js";
import type {
  EntityMap,
  TargetFields,
} from "../../packages/entity/src/types.js";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
function exact<A, B>(..._check: Equal<A, B> extends true ? [] : [never]) {}
const condition = (p: string, c: string) =>
  qe.eq(qe.field(p, "id"), qe.field(c, "user_id"));

/** Compiled by test:typecheck; never executed and does not connect to a database. */
export async function entityRunnerTypeChecks() {
  const User = new EntityBuilder("User", "users", "id")
    .addField("id", gql.type("ID"), "id", ([id]) => BigInt(String(id)))
    .addField("name", gql.type("String"), "name", ([name]) => String(name))
    .addField(
      "optional",
      gql.type("String", false, true),
      "optional",
      ([value]) => (value === null ? null : String(value)),
    )
    .addField("raw", gql.type("ID"))
    .addField("tags", gql.type("String", true), "tags", () => ["a", "b"])
    .addRelation("posts", { childEntity: "Post", array: true, condition })
    .build();
  const Post = new EntityBuilder("Post", "posts", "id")
    .addField("id", gql.type("Int"), "id", ([id]) => Number(id))
    .addField("title", gql.type("String"), "title", ([title]) => String(title))
    .addRelation("author", {
      childEntity: "User",
      fieldName: "writer",
      array: false,
      condition,
    })
    .build();
  const entities = { User, Post };
  const runner = createQueryRunner(entities);
  const users = await runner("User").fetch({
    target: ["id", "name", "optional", "raw", "tags"],
  });
  exact<
    typeof users,
    {
      id: bigint;
      name: string;
      optional: string | null;
      raw: unknown;
      tags: string[];
    }[]
  >();
  // @ts-expect-error unselected relation is not returned
  users[0].posts;
  // @ts-expect-error unknown raw DB values cannot be treated as numbers
  const rawNumber: number = users[0].raw;
  void rawNumber;
  // @ts-expect-error entity must be registered
  runner("Missing").fetch({ target: [] });
  // @ts-expect-error fields belong to the selected entity
  runner("Post").fetch({ target: ["name"] });
  // @ts-expect-error nonexistent fields are rejected
  runner("User").fetch({ target: ["missing"] });
  // @ts-expect-error relations must be selected as relations
  runner("Post").fetch({ target: ["author"] });
  runner("Post").fetch({
    // @ts-expect-error output alias is not a relation name
    target: [{ name: "writer", fields: () => ["name"] }],
  });
  runner("Post").fetch({
    // @ts-expect-error related fields must belong to the related entity
    target: [{ name: "author", fields: () => ["title"] }],
  });
  // @ts-expect-error missing child registration is rejected at construction
  createQueryRunner({ Post });

  const posts = await runner("Post").fetch({
    target: [
      "id",
      {
        name: "author",
        fields: () =>
          [
            "name",
            { name: "posts", fields: () => ["title"] as const },
          ] as const,
      },
    ],
  });
  exact<
    typeof posts,
    {
      id: number;
      writer: { name: string; posts: { title: string }[] } | null;
    }[]
  >();
  // @ts-expect-error single related entity can be null
  posts[0].writer.name;
  if (posts[0].writer) {
    const writer = posts[0].writer;
    exact<(typeof writer.posts)[number]["title"], string>();
  }
  const inline = await runner("Post").fetch({
    target: [{ name: "author", fields: () => ["name"] }],
  });
  exact<typeof inline, { writer: { name: string } | null }[]>();
  const postsRunner = runner("Post");
  const summary = postsRunner.select([
    {
      name: "author",
      fields: () => ["name", { name: "posts", fields: () => ["id"] }],
    },
    {
      name: "author",
      fields: () => [{ name: "posts", fields: () => ["title"] }],
    },
  ]);
  type PostSummary = SelectedEntity<typeof entities, "Post", typeof summary>;
  exact<
    PostSummary,
    { writer: { name: string; posts: { id: number; title: string }[] } | null }
  >();
  const summaries = await postsRunner.fetch({ target: summary });
  exact<typeof summaries, PostSummary[]>();
  const selection = [
    "name",
    { name: "posts", fields: () => ["id"] as const },
  ] as const satisfies EntitySelection<typeof entities, "User">;
  const selected = await runner("User").fetch({ target: selection });
  exact<typeof selected, { name: string; posts: { id: number }[] }[]>();
  const dynamic: ("name" | "optional")[] =
    Math.random() > 0.5 ? ["name"] : ["optional"];
  const partial = await runner("User").fetch({ target: dynamic });
  exact<typeof partial, { name?: string; optional?: string | null }[]>();
  // @ts-expect-error dynamic selections do not guarantee presence
  const requiredName: string = partial[0].name;
  void requiredName;

  exact<
    SelectedEntity<typeof entities, "User", readonly ["id", "name"?]>,
    { id: bigint; name?: string }
  >();
  const prefix = await runner("User").fetch({ target: ["id", ...dynamic] });
  exact<
    typeof prefix,
    { id: bigint; name?: string; optional?: string | null }[]
  >();

  const conditional = await runner("User").fetch({
    target: [Math.random() > 0.5 ? "name" : "optional"],
  });
  exact<typeof conditional, { name?: string; optional?: string | null }[]>();
  const targetUnion =
    Math.random() > 0.5 ? (["name"] as const) : (["optional"] as const);
  const union = await runner("User").fetch({ target: targetUnion });
  exact<typeof union, ({ name: string } | { optional: string | null })[]>();
  const nestedDynamic: ("name" | "optional")[] = ["name"];
  const nested = await runner("Post").fetch({
    target: [{ name: "author", fields: () => nestedDynamic }],
  });
  exact<
    typeof nested,
    { writer: { name?: string; optional?: string | null } | null }[]
  >();
  const maybeEntity: "Post" | "User" = Math.random() > 0.5 ? "Post" : "User";
  const byEntity = await runner(maybeEntity).fetch({ target: ["id"] });
  exact<typeof byEntity, ({ id: bigint } | { id: number })[]>();
  // @ts-expect-error an invalid field is rejected even among valid fields
  runner("User").fetch({ target: ["name", "typo"] });
  runner("Post").fetch({
    target: [
      // @ts-expect-error nested relationship names are checked too
      { name: "author", fields: () => [{ name: "typo", fields: () => [] }] },
    ],
  });
  const deep = await runner("User").fetch({
    target: [
      {
        name: "posts",
        fields: () => [
          {
            name: "author",
            fields: () => [{ name: "posts", fields: () => ["title"] }],
          },
        ],
      },
    ],
  });
  exact<
    typeof deep,
    { posts: { writer: { posts: { title: string }[] } | null }[] }[]
  >();
  const many: boolean = Math.random() > 0.5;
  const Flexible = new EntityBuilder("Flexible", "flexible", "id")
    .addField("id", gql.type("Int"))
    .addRelation("link", { childEntity: "User", condition, array: many })
    .build();
  const flexible = await createQueryRunner({ Flexible, User, Post })(
    "Flexible",
  ).fetch({
    target: [{ name: "link", fields: () => ["name"] }],
  });
  exact<
    typeof flexible,
    { link: { name: string } | { name: string }[] | null }[]
  >();

  const schema = new GQLBuilder().addEntity(User, Post);
  const viaSchema = await createQueryRunner(schema.entities)("Post").fetch({
    target: ["title"],
  });
  exact<typeof viaSchema, { title: string }[]>();
  const legacy = new EntityBuilder("Legacy", "legacy", "id")
    .addField(
      "id",
      gql.type("Int"),
      () => ["id"],
      ([id]) => Number(id),
    )
    .addRelation("owner", "user", "User", condition, false)
    .build();
  const legacyRows = await createQueryRunner({
    Legacy: legacy,
    User,
    Post,
  })("Legacy").fetch({
    target: [{ name: "owner", fields: () => ["id"] as const }],
  });
  exact<typeof legacyRows, { user: { id: bigint } | null }[]>();
  const wide: EntityMap = entities;
  const wideTarget: TargetFields = ["name"];
  await createQueryRunner(wide)("User").fetch({ target: wideTarget });

  const empty = await runner("User").fetch({ target: [] });
  exact<typeof empty, Record<never, never>[]>();
}

export async function boundRunnerTypes() {
  const User = new EntityBuilder("User", "users", "id")
    .write({
      create: (data: { name: string }) => ({ name: data.name }),
      update: (data: { name?: string }) => ({ ...data }),
    })
    .addColumn("id", gql.type("Int"), Number)
    .build();
  const runner = createQueryRunner({ User });
  const users = runner("User");
  const target = users.select(["id"]);
  const rows: { id: number }[] = await users.fetch({ target });
  const count: number = await users.count();
  const exists: boolean = await users.exists();
  void [rows, count, exists];
  await users.create({ data: { name: "Alice" } });
  // @ts-expect-error a bound operation cannot select another entity
  users.create({ entity: "User", data: { name: "Alice" } });
  // @ts-expect-error create input is inferred from the bound entity
  users.create({ data: { name: 1 } });
  // @ts-expect-error update requires an explicit predicate
  users.updateWhere({ data: { name: "Bob" } });
  // @ts-expect-error operations require an entity-bound runner
  runner.create({ entity: "User", data: { name: "Alice" } });
  const typed = createQueryRunner(
    { User },
    { context: (_raw: unknown) => ({ tenant: 1 }) },
  )("User");
  // @ts-expect-error standalone runner requires explicit context, including when omitting arguments
  typed.count();
  // @ts-expect-error standalone runner requires explicit context
  typed.exists();
}
