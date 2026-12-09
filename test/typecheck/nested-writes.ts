import { QExpr as qe } from "@kataori/db";
import {
  createKataori,
  createQueryRunner,
  EntityBuilder,
  gql,
  type NestedWrites,
} from "../../packages/entity/src/index.js";

const byId = ({
  field,
}: {
  field: (column: string) => ReturnType<typeof qe.field>;
}) => qe.eq(field("id"), qe.value(1));
const User = new EntityBuilder("User", "users", "id")
  .write({
    create: (data: { name: string }) => data,
    update: (data: { name?: string }) => data,
  })
  .addColumn("id", gql.type("Int"), Number)
  .addEntityField("posts", "Post", {
    array: true,
    condition: (a, b) => qe.eq(qe.field(a, "id"), qe.field(b, "author_id")),
    write: { owner: "child", columns: { id: "author_id" } },
  })
  .build();
const Post = new EntityBuilder("Post", "posts", "id")
  .write({
    create: (data: { title: string }) => data,
    update: (data: { title?: string }) => data,
  })
  .addColumn("id", gql.type("Int"), Number)
  .addEntityField("author", User, {
    condition: (a, b) => qe.eq(qe.field(a, "author_id"), qe.field(b, "id")),
    write: { owner: "parent", columns: { author_id: "id" } },
  })
  .addEntityField("readOnlyAuthor", User, {
    condition: (a, b) => qe.eq(qe.field(a, "author_id"), qe.field(b, "id")),
  })
  .build();
const entities = { User, Post };
const runner = createQueryRunner(entities);
void runner("Post").create({
  data: { title: "A" },
  relations: {
    author: {
      create: {
        data: { name: "Alice" },
        relations: { posts: [{ create: { data: { title: "Nested" } } }] },
      },
    },
  },
});
void runner("Post").updateWhere({
  data: {},
  where: byId,
  relations: { author: { update: { data: { name: "Updated" } } } },
});
void runner("User").updateWhere({
  data: {},
  where: byId,
  relations: {
    posts: [
      { update: { data: { title: "Changed" }, where: byId } },
      { connect: { where: byId } },
    ],
  },
});
const named: NestedWrites<typeof entities, "Post"> = {
  author: { connect: { where: byId } },
};
void named;
const wrongCreate: NestedWrites<typeof entities, "Post", unknown, "create"> = {
  author: {
    create: {
      // @ts-expect-error child create uses User's input
      data: { title: "Wrong" },
    },
  },
};
void wrongCreate;
const wrongShape: NestedWrites<typeof entities, "User"> = {
  // @ts-expect-error to-many relation requires an array
  posts: { connect: { where: byId } },
};
void wrongShape;
const unknown: NestedWrites<typeof entities, "Post"> = {
  // @ts-expect-error unknown relation
  missing: { connect: { where: byId } },
};
void unknown;
const readOnly: NestedWrites<typeof entities, "Post"> = {
  // @ts-expect-error read-only relation has no write mapping
  readOnlyAuthor: { connect: { where: byId } },
};
void readOnly;
const updateOnCreate: NestedWrites<typeof entities, "Post", unknown, "create"> =
  {
    author: {
      // @ts-expect-error cannot update an existing child of a new parent
      update: { data: { name: "N" } },
    },
  };
void updateOnCreate;
const missingWhere: NestedWrites<typeof entities, "User"> = {
  posts: [
    {
      // @ts-expect-error to-many update requires a selector
      update: { data: { title: "N" } },
    },
  ],
};
void missingWhere;
const both: NestedWrites<typeof entities, "Post"> = {
  // @ts-expect-error choose one operation per relation entry
  author: { create: { data: { name: "N" } }, connect: { where: byId } },
};
void both;
const app = createKataori({
  entities,
  context: (_raw: unknown) => ({ tenant: 1 }),
});
void app.run({ tenant: 1 }, () =>
  app.runner("Post").create({
    data: { title: "Typed ctx" },
    relations: {
      author: {
        connect: {
          where: ({ ctx, field }) =>
            qe.eq(field("tenant"), qe.value(ctx.tenant)),
        },
      },
    },
  }),
);

export function dynamicCardinality(array: boolean) {
  const Dynamic = new EntityBuilder("Dynamic", "dynamic", "id")
    .write({ create: (data: { id: number }) => data })
    .addColumn("id", gql.type("Int"), Number)
    .addEntityField("posts", Post, {
      array,
      condition: (a, b) => qe.eq(qe.field(a, "id"), qe.field(b, "author_id")),
      write: { owner: "child", columns: { id: "author_id" } },
    })
    .build();
  const runner = createQueryRunner({ Dynamic, User, Post });
  return runner("Dynamic").create({
    data: { id: 1 },
    relations: {
      posts: array
        ? [{ create: { data: { title: "Many" } } }]
        : { create: { data: { title: "One" } } },
    },
  });
}
