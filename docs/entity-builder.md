# EntityBuilder

`EntityBuilder` defines fields, selected columns, and relations. Import it from `@kataori/entity` in ESM or CommonJS.

For `addColumn`, `select`, single-row lookups, transactions, and single-entity GraphQL queries, see the [application guide](v2-application.md).

```ts
import { EntityBuilder, GQLBuilder, createQueryRunner, fieldInput, gql } from "@kataori/entity";
import { qe, QExpr } from "@kataori/db";
```

```ts
const user = new EntityBuilder("User", "users", "user_id")
  // Pass the column name if it differs from the field name.
  .addField("id", gql.type("ID"), "user_id")
  // Omit the column name to read the column with the same name as the field.
  .addField("name", gql.type("String"))
  // Pass multiple columns as an array and combine their values in the resolver.
  .addField(
    "fullName",
    gql.type("String"),
    ["first_name", "last_name"],
    ([first, last]) => `${first} ${last}`,
  )
  .addRelation("posts", {
    childEntity: "Post",
    array: true,
    condition: (parent, child) =>
      qe.eq(qe.field(parent, "user_id"), qe.field(child, "user_id")),
  })
  .build();
```

Set `array` to `true` for a to-many relation and `false` for a to-one relation. The relation name is also its default output name. Set `fieldName` to override it. Field names, relation names, and relation output names must not conflict.

Supply a callback when a column depends on context or a SQL alias. Column selections can include SQL functions, raw expressions, and related fields.

```ts
builder.addField("upperName", gql.type("String"), (_context, alias) => [
  qe.fn("UPPER", [qe.field(alias, "name")]),
]);

// The positional argument form is also supported.
builder.addRelation("posts", "posts", "Post", condition, true);
```

Fixed column lists and the identifying columns passed to the constructor accept readonly arrays. The resolver receives `unknown[]` in column order.

`build()` returns an independent definition. Later additions to the builder do not affect existing entities. Changes to the original identifying columns, fixed column lists, GraphQL type settings, or the returned entity's fields, settings, and relations do not mutate the builder. Callbacks and the internals of expression and relation nodes are shared. Their authors control the effects of subsequent mutation.

## Compute a field from related values

Include a relation selection in an `addField` column list. Its `fields` are field names on the related entity. The parent receives the child's resolved values even when a child field depends on multiple columns or another relation.

```ts
const post = new EntityBuilder("Post", "posts", "id")
  .addField("id", gql.type("ID"))
  .addRelation("author", {
    childEntity: "User",
    array: false,
    condition: (post, user) =>
      qe.eq(qe.field(post, "author_id"), qe.field(user, "id")),
  })
  .addField(
    "authorName",
    gql.type("String", false, true),
    [{ name: "author", fields: () => ["fullName"] }],
    ([author]) => author === null ? null : (author as [string])[0],
  )
  .build();
```

For example, `User.fullName` can combine `first_name` and `last_name`. A to-one input is a tuple of selected values, or `null` when no row exists. If the row exists but its selected value is NULL, the input is `[null]`.

A to-many input is an array of tuples, or `[]` when there are no rows. For example, sum the computed `Item.doubled` values across an `items` relation.

```ts
builder.addField(
  "total",
  gql.type("Float"),
  [{ name: "items", fields: () => ["doubled"] }],
  ([items]) => (items as number[][]).reduce((sum, [value]) => sum + value, 0),
);
```

The runner collects the SQL rows and evaluates child resolvers before parents. It groups repeated JOIN rows by identifying columns, fetching those columns internally even when the caller omits them. Each resolver runs once per selection and entity row. Cyclic computed dependencies and multiple distinct identities in a to-one relation raise errors.

Select the relation in a `fetch` target to return it directly. To-one relations return an object or `null`. To-many relations return an array of objects. Use the same syntax for deeper relations.

```ts
await runner("Post").fetch({
  target: [
    "id",
    "authorName",
    { name: "author", fields: () => ["fullName"] },
  ],
});
```

`limit` and `offset` count parents. For related selections, the runner selects parent IDs first, fetches the complete relations for those parents, and then aggregates. Predicates on related columns select parents without truncating the returned child arrays. `limit: 0` returns `[]` without SQL. Repeated selections of a relation recursively merge child fields and return types.

## Runner type inference

`EntityBuilder` retains field names and resolver return types. Pass the result of `build()` directly to `createQueryRunner` to check entity names, fields, and nested selections. Results include only the selected fields.

```ts
const User = new EntityBuilder("User", "users", "id")
  .addField("name", gql.type("String"), "name", ([value]) => String(value))
  .build();

const Post = new EntityBuilder("Post", "posts", "id")
  .addField("title", gql.type("String"), "title", ([value]) => String(value))
  .addRelation("author", {
    childEntity: "User",
    array: false,
    condition: (post, user) =>
      qe.eq(qe.field(post, "author_id"), qe.field(user, "id")),
  })
  .build();

const entities = { User, Post };
const runner = createQueryRunner(entities);
const posts = await runner("Post").fetch({
  target: ["title", { name: "author", fields: () => ["name"] }],
});
// { title: string; author: { name: string } | null }[]

// Type error: Post has no name field.
// runner("Post").fetch({ target: ["name"] });
```

To-many relations infer arrays. To-one relations include `null`. Use the output name for a relation with `fieldName`. Entities can reference each other. Register every referenced entity with the runner.

A GraphQL declaration such as `gql.type("String")` does not convert a database value, so a field without a parser or resolver remains `unknown`. Returning a validated value from a resolver preserves its type, including bigint, nullable values, arrays, and custom objects. The low-level `addField` accepts `unknown[]`. Use `addComputedField` or `addRelatedField` to check inputs and consistency with the GraphQL declaration.

Define reusable selections with `runner("Post").select(...)`. Use `SelectedEntity` to derive the type of a single result from the same selection.

```ts
import type { SelectedEntity } from "@kataori/entity";

const postsRunner = runner("Post");
const target = postsRunner.select([
  "title",
  { name: "author", fields: () => ["name"] },
]);
type PostSummary = SelectedEntity<typeof entities, "Post", typeof target>;
// { title: string; author: { name: string } | null }

const summaries: PostSummary[] = await postsRunner.fetch({ target });
```

Outside the runner, import the `EntitySelection` type from `@kataori/entity` and use `as const satisfies EntitySelection<typeof entities, "Post">` to check field names.

Fields that a dynamic array or conditional selection may omit become optional. Preserve the inferred `build()` type. Widening to `Entity` or `EntityMap` permits dynamic registration but loses specific field names and types.

`new GQLBuilder().addEntity(User, Post).entities` preserves the same inference. Chain builder methods or use their return values. Calling a method without capturing its result cannot update the type of an existing variable. Let the resolver infer its return type where possible. Supplying partial type arguments such as `addField<T>(...)` widens the field name to `string`.

## Expose another entity as a field

`addEntityField` exposes a joined entity as a nested object. Pass a built entity as the second argument, or a name for self-references and mutually referencing entities. Supply the JOIN `condition` and set `array: true` for a to-many field.

```ts
const User = new EntityBuilder("User", "users", "id")
  .addField("name", gql.type("String"), "name", ([name]) => String(name))
  .build();

const Post = new EntityBuilder("Post", "posts", "id")
  .addField("title", gql.type("String"), "title", ([title]) => String(title))
  .addEntityField("author", User, {
    condition: (post, user) =>
      QExpr.eq(QExpr.field(post, "author_id"), QExpr.field(user, "id")),
  })
  .build();

// Register child entities explicitly. Entries in the same addEntity call can appear in any order.
const builder = new GQLBuilder().addEntity(Post, User);
const runner = createQueryRunner(builder.entities);
const posts = await runner("Post").fetch({
  target: ["title", { name: "author", fields: () => ["name"] }],
});
// { title: string; author: { name: string } | null }[]
```

A missing to-one relation returns `null`, and a missing to-many relation returns `[]`. Their GraphQL types are `author: User` and `authors: [User!]!`, respectively. An entity can consist entirely of nested entities. Select child fields explicitly with `fields` rather than `target: ["author"]`. Type inference includes deeper selections and child resolver results.

For a self-reference, use `.addEntityField("manager", "User", { condition })`. For mutual references, use names on both sides and register them together with `addEntity(A, B)`. `addRelation` defines a JOIN without exposing a GraphQL field. A computed field's `columns` can reference a relation created by `addEntityField`. Passing an entity object does not register it. A missing referenced entity produces a type error when constructing a typed runner or a runtime error in `GQLBuilder.addEntity`.

## Computed fields with typed inputs

Use `fieldInput` to convert and validate database values. Its return type becomes the resolver input type. `addComputedField` and `addRelatedField` check return types for built-in scalars, arrays, and null and validate values at runtime, including Int ranges, finite Floats, and array elements. Provide conversion and validation for custom scalars.

`gql.type` does not convert values. DECIMAL retains its string representation.

```ts
const Item = new EntityBuilder("Item", "items", "id")
  .addComputedField("quantity", gql.type("Int"), [
    fieldInput.column("quantity", Number),
  ], ([quantity]) => quantity)
  .build();

const Order = new EntityBuilder("Order", "orders", "id")
  .addEntityField("items", Item, {
    array: true,
    condition: (order, item) =>
      qe.eq(qe.field(order, "id"), qe.field(item, "order_id")),
  })
  .addRelatedField("quantity", gql.type("Int"), "items", Item, ["quantity"],
    (items) => items.reduce((sum, [quantity]) => sum + quantity, 0))
  .build();
```

`addRelatedField` checks the relation name, child entity, and child fields. To-one inputs are tuples or null. To-many inputs are arrays of tuples. A child selection can itself include computed fields.

Pass `context: parseContext` to `createQueryRunner`. Its return type flows into `fetch({ ctx, ... })`, `where({ ctx, field, alias })`, and relation `fields(ctx)`. Use `fieldInput.withContext(parseContext, (ctx, alias) => [...])` for a typed context in column callbacks.

## Predicates, scopes, and soft deletion

```ts
const Post = new EntityBuilder("Post", "posts", "id")
  .scope("tenant", parseContext, ({ ctx, field }) =>
    qe.eq(field("tenant_id"), qe.value(ctx.tenantId)))
  .softDelete() // Filters on deleted_at IS NULL. Use softDelete("removed_at") for a different column.
  .addColumn("id", gql.type("Int"), Number)
  .build();
const runner = createQueryRunner({ Post }, { context: parseContext });
await runner("Post").fetch({
   target: ["id"], ctx: { tenantId: 1 }, alias: "p",
  where: ({ field }) => qe.eq(field("id"), qe.value(10)),
});
```

The application supplies `parseContext`, which validates an unknown value and returns `{ tenantId: number }`. Scope parsers receive the runner's parsed context and must also accept that shape. Register `scope("tenant", parseContext, predicate)` to AND the predicate with the caller's `where` on scoped reads. A static scope can use `scope(({ field }) => qe.eq(field("published"), qe.value(true)))`. Multiple scopes combine with AND. `where` accepts a SQL expression or a typed callback taking `{ ctx, alias, field }`. `field` accepts database column names, including columns hidden from GraphQL.

Related scopes apply in the JOIN's ON clause. Invisible children become null or empty arrays while their parents remain visible. The same predicates apply to related computations, parent paging, batched reads, single-row reads, and GraphQL. Invalid scope context or a missing return from a scope or `where` callback fails before SQL execution.

`softDelete` uses scopes to exclude deleted rows. Add a nullable timestamp column through a migration. Write the timestamp to delete and NULL to restore. The scope does not create columns, change rows, or cascade. Entity updates honor it. Direct SQL bypasses it. [Validation, tenant checks, and transactional deletion examples](v2-application.md)

Register named scopes with `scope(name, predicate)` or `scope(name, parser, predicate)`. The scope created by `.softDelete()` is always named `softDelete`, even with a custom column name.

```ts
await runner("Post").fetch({
   target: ["id"], ctx: { tenantId: 1 },
  scopes: { disable: ["softDelete"] }, // Keep the tenant filter.
});
```

Disabling named scopes removes matching scopes from the root and all nested entities. You can disable several names. Unregistered names have no effect, an empty list preserves normal behavior, and anonymous scopes remain active. Empty or duplicate names on the same entity are rejected. Different entities can share a name. Each build copies named definitions.

Set `scopes: false` to disable every scope, including anonymous scopes, for one read.

```ts
await runner("Post").fetch({
   target: ["id"], ctx: { tenantId: 1 }, scopes: false,
  where: ({ field }) => qe.isNotNull(field("deleted_at")),
});
```

This covers tenants, soft deletion, related entities at every depth, and related calculations. Caller predicates, JOIN conditions, and runner context validation still apply. Disabled scope parsers and callbacks do not run. The same option works with `fetchOne`, `fetchOneOrThrow`, and server-side GraphQL query options. Omit it or pass true for ordinary behavior. Other concurrent or subsequent reads are unaffected.

## Connections, pagination, and result size

```ts
import { getDbClient } from "./dbClient.js";
const runner = createQueryRunner(entities, { client: getDbClient });
// You can also pass an async factory or a transaction as the client.
await getDbClient().withTransaction(async (transaction) => {
  const txRunner = createQueryRunner(entities, { client: transaction });
  return txRunner("Order").fetch({ target: ["quantity"], limit: 20 });
});
```

The runner takes the SQL dialect from the supplied client. The caller owns connection release and transaction commit or rollback. When multiple SQL statements need a consistent view, supply a transaction with the required isolation level.

By default the runner fetches independent relation branches in batches. Two arrays of 100 children for one parent require one parent ID row plus 100 rows per branch. `batchSize` groups parent IDs and defaults to 500. Choose `relationStrategy: "joined"` to disable splitting. Cross-branch JOIN conditions, SQL functions, or raw expressions can require a joined query. Related reads with a SQL function or raw expression evaluate the complete matching set before returning the page, without `batchSize` splitting. For example, `COUNT(*) OVER()` counts matching JOIN rows outside the page too. Even a small `limit` may fetch many rows. Consider a dedicated aggregate query for large sets. Parent filtering may still require joins across several branches. Use a parent limit to page large results.

Parents follow `sort`, with ascending identifying columns as tie-breakers. When sorting by a related column, the first JOIN row in the requested order determines the parent's rank. This may use window functions on MySQL 8+ and PostgreSQL. Paged or batched child arrays use ascending identifying columns. Parent pagination with related reads and `GROUP BY`/`HAVING` is rejected because the result would be ambiguous. Use a separate aggregate query.

### Cursor pages filtered by aggregate values

To list 20 orders with at least three paid items, ordered by their highest item price, define `count` and `max` with `addAggregateField`. Reference `aggregate("paidItemCount")` in `fetchCursorPage.where` and use `{ field: "maxItemAmount", direction: "DESC", nulls: "last" }` in `orderBy`. Aggregates used only to filter or sort may be omitted from `target`. [Full example](../packages/entity/README.md#sort-parents-by-relation-aggregates)

`aggregatePageStrategy.standard` selects a page from per-parent aggregate values. Choose `aggregatePageStrategy.childIndex` for an individual call when scanning high-priced items can locate eligible orders early. Both strategies support MySQL 8 and PostgreSQL. For an index scan in PostgreSQL, specify NULL last explicitly because descending order defaults to NULL first. [Indexes and usage](../packages/entity/README.md#accelerate-highest-amount-pages-with-a-child-index)

## Custom types

### gql.defineScalar

`gql.defineScalar(name, { validate, decode, encode })` converts between a GraphQL wire value and an application value. For money in cents, for example, a client can send an integer string and the resolver can compute with a bigint.

```ts
import { createKataori, gql } from "@kataori/entity";

const Cents = gql.defineScalar("Cents", {
  validate: (value): value is bigint => typeof value === "bigint" && value >= 0n,
  decode: (input) => {
    if (typeof input !== "string" || !/^(0|[1-9][0-9]*)$/.test(input))
      throw new TypeError("Expected a non-negative integer string");
    return BigInt(input);
  },
  encode: (value) => value.toString(),
});

const app = createKataori({ entities: {}, types: [Cents] });
app.query("addOneCent", {
  args: { amount: gql.type(Cents) },
  type: gql.type(Cents),
  resolve: ({ args }) => args.amount + 1n,
});
```

Scalar `validate` checks application values in both directions. For `{ addOneCent(amount: "125") }`, the sequence is as follows.

| Direction | Order | Example |
| --- | --- | --- |
| Input | `decode` → `validate` | Validate the `125n` returned by `decode("125")` and pass it to the resolver |
| Output | `validate` → `encode` | Validate the resolver's `126n` and send the `"126"` returned by `encode(126n)` |

Passing `"1.25"` makes `decode` throw and skips input validation and the resolver. A false return from `validate` after decoding also stops execution before the resolver. On output, failed validation skips `encode` and GraphQL returns a field error.

Register the type and conversions in `types: [Cents]`. Passing the definition to `gql.type(Cents)` also infers resolver argument types. Operation `decode`, `check`, and `guards` receive values after scalar conversion. Kataori can call the same `validate` more than once when checking arguments and results. GraphQL may also call `decode` when validating inline arguments. Keep all three functions synchronous and free of side effects.

### gql.defineType

Map a TypeScript type to a GraphQL name with `gql.defineType(definition, typeGuard)`. Supported definitions include scalars, enums, objects, unions, and inputs. The example below preserves monetary precision.

```ts
import { EntityBuilder, GQLBuilder, gql, fieldInput, createQueryRunner } from "@kataori/entity";

class Money {
  constructor(readonly amount: string) {}
}
const MoneyType = gql.defineType(
  { name: "Money", type: "scalar" },
  (value): value is Money => value instanceof Money,
);
const schema = new GQLBuilder().addType(MoneyType);
const Invoice = new EntityBuilder("Invoice", "invoices", "id")
  .addComputedField(
    "amount",
    schema.type("Money"), // gql.type(MoneyType) refers to the same type.
    [fieldInput.column("amount", String)],
    ([amount]) => new Money(amount),
  )
  .build();
const runner = createQueryRunner(schema.addEntity(Invoice).entities);
const rows = await runner("Invoice").fetch({ target: ["amount"] });
rows[0].amount.amount; // Money.amount: string
```

`addComputedField` and `addRelatedField` check return types and invoke the guard at runtime without converting the result. Arrays validate each element. Only nullable declarations allow null. Convert database values in `fieldInput` or the resolver. The low-level `addField` leaves raw values as `unknown` and does not validate its return value.

```ts
const State = gql.defineType(
  { name: "State", type: "enum", values: ["OPEN", "CLOSED"] },
  (value): value is "OPEN" | "CLOSED" => value === "OPEN" || value === "CLOSED",
);
const Label = gql.defineType(
  { name: "Label", type: "object", fields: { text: gql.type("String") } },
  (value): value is { text: string } =>
    typeof value === "object" && value !== null &&
    "text" in value && typeof value.text === "string",
);
const types = new GQLBuilder().addType(State, Label);
const state = types.type("State");
const labels = gql.type(Label, true, true); // { text: string }[] | null
```

The author must supply a guard consistent with the GraphQL definition. For a scalar declared with `gql.defineType`, register a `GraphQLScalarType` for input and output conversion. `gql.defineScalar` combines both steps. `defineType` does not register server resolvers or integrate with code generation automatically. GraphQL input types are restricted to arguments.

Register definitions on each builder. Chain `addType` or capture its result to preserve typed name lookup. A bare `gql.type("Money")` has no custom type mapping. Pass the definition object or use a registered builder. The existing APIs use different argument orders: `gql.type(definition, array, nullable)` and `builder.type(name, nullable, array)`.

### Accept an input and return a union

Pass search criteria as an `input`. To represent a match and a missing result with different object types, register both in a `union` and use `resolveTypes` to choose the GraphQL type name for the returned object.

```ts
import { createKataori, gql } from "@kataori/entity";

const Filter = gql.defineType(
  { name: "SearchFilter", type: "input", fields: { term: gql.type("String") } },
  (v): v is { term: string } =>
    typeof v === "object" && v !== null && "term" in v && typeof v.term === "string",
);
const Match = gql.defineType(
  { name: "Match", type: "object", fields: { title: gql.type("String") } },
  (v): v is { title: string } =>
    typeof v === "object" && v !== null && "title" in v && typeof v.title === "string",
);
const Missing = gql.defineType(
  { name: "Missing", type: "object", fields: { reason: gql.type("String") } },
  (v): v is { reason: string } =>
    typeof v === "object" && v !== null && "reason" in v && typeof v.reason === "string",
);
const Result = gql.defineType(
  { name: "SearchResult", type: "union", types: [gql.type(Match), gql.type(Missing)] },
  (v): v is { title: string } | { reason: string } => Match.validate(v) || Missing.validate(v),
);
const app = createKataori({
  entities: {},
  types: [Filter, Match, Missing, Result],
  resolveTypes: { SearchResult: (value) => Match.validate(value) ? Match.name : Missing.name },
});
app.query("search", {
  args: { filter: gql.type(Filter) },
  type: gql.type(Result),
  resolve: ({ args }) => args.filter.term === "Kataori"
    ? { title: "Kataori" }
    : { reason: "No match" },
});
```

Clients distinguish cases with `__typename` and use inline fragments for fields specific to each type.

```graphql
query Search($filter: SearchFilter!) {
  search(filter: $filter) {
    __typename
    ... on Match { title }
    ... on Missing { reason }
  }
}
```

## Build an executable GraphQL schema

Use `runner(entity).count({ ctx, where })` and `.exists({ ctx, where })` for root counts and existence checks. They apply scopes and soft deletion without a `target` and return `number` and `boolean`, respectively. [Examples](v2-application.md#count-rows-and-check-existence)

Register entities, custom types, a client, and context with `createKataori`. `build()` returns an executable `GraphQLSchema`, SDL `typeDefs`, and a typed `runner`. `app.runner` inherits context inside `app.run(ctx, callback)` and GraphQL operations. `app.transaction(callback)` shares a connection throughout the async operation, including `app.db.query/command`. Transactions cannot nest. An explicit `withClient(client)` overrides the shared connection. Register public queries and mutations explicitly. [Async context and transactions](v2-application.md#share-context-and-transactions-between-services)

Each operation can define `decode(args)`, `check(env)`, and `guards: [guard1, guard2]`. `env.params` holds the decoded type and `env.args` the GraphQL argument type. Without `decode`, `params` equals `args`. `check` accepts one function or an array. Guards are an array of sync or async functions receiving `{ ctx, params }`. Share guards with `OperationGuard<Context, Params>`. Checks run before guards, then the resolver. Each check or guard must return true to proceed. Rejected checks give `BAD_USER_INPUT` and rejected guards give `FORBIDDEN`. Thrown errors propagate. `entityQuery` and `entityQueryOne` support the same hooks. [Shared checkers and mutation examples](v2-application.md#register-argument-decoding-validation-and-permission-checks)

```ts
import { createKataori, gql } from "@kataori/entity";
import { graphql } from "graphql";
import { getDbClient } from "./dbClient.js";
import { User, Post } from "./entities.js";

const app = createKataori({
  entities: { User, Post }, // Each key must match the entity name.
  client: getDbClient,
})
  .entityQuery("users", {
    entity: "User",
    args: { limit: gql.type("Int", false, true) },
    query: ({ args }) => ({ limit: args.limit ?? 20 }),
  })
  .query("health", {
    type: gql.type("String"),
    resolve: () => "ok",
  });

export const { schema, typeDefs, runner } = app.build();
const result = await graphql({
  schema,
  source: "{ users(limit: 10) { name posts { title } } }",
  contextValue: {},
});
```

Pass `schema` to the GraphQL server to include the registered resolvers and custom scalars. SDL alone omits resolvers. `build()` requires a valid Query root and rejects invalid types, missing scalar implementations, and unregistered resolvers. Rebuild after adding operations.

`entityQuery` returns an array of the specified entity. It passes GraphQL selections to the runner, handling relations, aliases, fragments, `@skip`, `@include`, and `__typename`. Object-valued computed fields are distinct from database relations. The `query` callback can return runner options such as `where`, `sort`, `limit`, `offset`, and `lock`. Convert public inputs to DSL expressions in this callback instead of passing them as SQL. Parent paging and SQL expression reads use the runner's semantics.

Register custom operations with `query` or `mutation`. Resolvers receive `{ args, ctx, info, runner }` with typed arguments, context, and result. Nullable arguments may be omitted or null. After GraphQL coercion, custom guards validate arguments and results. A `context` parser validates and converts context before invoking each root resolver. Pass the validated `ctx` to the resolver's runner.

```ts
app.mutation("renameUser", {
  type: gql.type("Boolean"),
  args: { id: gql.type("ID"), name: gql.type("String") },
  resolve: async ({ args, ctx }) => {
    // The app handles authorization, updates, and transaction boundaries.
    await renameUser(args.id, args.name, ctx);
    return true;
  },
});
```

You can inject an existing transaction as `client`. The caller retains responsibility for commit and rollback.

Register `gql.defineScalar` types in `types`. For an existing `GraphQLScalarType`, pass the definition in `types: [DateTime]` and the implementation in `scalars: [DateTimeScalar]`. Its `serialize`, `parseValue`, and `parseLiteral` hooks attach to the schema. References to BigInt or Decimal use the built-in precision-preserving scalars. Select a union member with `resolveTypes: { Result: resolveResult }`. The callback also receives parsed context.

## Define entity writes

`.write({ create, update })` maps input to database column values for `runner(entity).create({ data, ctx })` and `.update({ data: { id, ...changes }, ctx })`. With `.write(parseContext, { ... })`, the callback receives validated context as its second argument. Input types survive later field and relation additions.

`update` requires every database primary key column. Use `updateWhere({ data, where, ctx })` for conditional or bulk updates with a required `where`. Both honor scopes. A create callback can assign a tenant from context. Default writes return `CommandResponse`. `updateOrThrow` throws for a missing row. With `returning: ["id", "name"]`, `update` and `updateOrThrow` read back a typed selection in the same transaction and accept same-value updates. Writes do not reverse computed fields or relations or automatically expose GraphQL mutations. [Write semantics and soft deletion](v2-application.md#create-and-update-entities)

### Generate a column value on create

On a handwritten entity, `.generatedColumn(dbColumn, generate, parse)` supplies a default when the create mapper omits the column. Explicit and generated values both pass through `parse(value)` before INSERT. Updates call neither function. For a string tracking code, for example, use `randomUUID` from `node:crypto` with `.generatedColumn("tracking_code", randomUUID, value => orders.columns.tracking_code.parse(value))`.

`entityFromTable` inherits generation from `column.uuidv4()` and `column.uuidv7()` even when those columns are not public. Define the policy once on the table. [Generate a UUID primary key](uuid-global-ids.md)

## Write related entities

`addEntityField` and the options form of `addRelation` accept `write: { owner: "parent" | "child", columns: { parentColumn: "childColumn" } }`. Use `relations` on `runner(entity).create/update/updateWhere` to create, connect, or update related rows. To-one, to-many, composite keys, and nested writes share one transaction.

[Definitions, types, transactions, and constraints](v2-application.md#create-and-update-related-entities-together)

## Primary key lookups and default selections

`runner("User").findById(id, { target: ["name"] })` builds the key predicate. With `.defaultSelection(["id", "name"])`, simply call `findById(id)`. Select relations with `{ name: "posts", fields: ["title"] }`. Missing rows yield null, or an exception from `findByIdOrThrow`. Scopes and the current transaction apply.

`addColumn` preserves key input types from parser results and database column names. Composite key inputs are objects with database column names. For hidden columns, specify the type with `.primaryKey({ id: column.integer() })`. Use `{ column, parse }` to transform API inputs, or a function for a custom parser alone. [Examples and constraints](v2-application.md#look-up-rows-by-primary-key)

## Context columns and timestamps

```ts
.contextColumn("tenant", "tenant_id", parseContext, ctx => ctx.tenantId)
.timestamps({ createdAt: "created_at", updatedAt: "updated_at" })
```

`contextColumn` combines a named scope with automatic assignment on create. Update mappers cannot assign it, even with the scope disabled. `timestamps` sets both columns on create and only the update time on update. Customize column names, set one to `false`, or inject a test clock with `now: () => Date`. Omit managed columns from write mapper results.

Related creates, updates, and child-owned connects also apply these settings. Define the physical columns in a migration and expose fields with `addColumn` as needed. [Detailed semantics](v2-application.md#configure-tenant-columns-and-timestamps) · [Implementation guide](ai-guide.md)
