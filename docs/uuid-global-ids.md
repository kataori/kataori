# UUIDs and GraphQL global IDs

GraphQL identifies a user as `user:<uuid>`. The database stores only the UUID. When a post references its author, the following values identify the same user.

| Location | Example ID |
| --- | --- |
| GraphQL variable `$id: UserID!` and response field `user.id` | `user:01912345-6789-7abc-8123-456789abcdef` |
| Resolver `params.id` and argument to `findById` | `01912345-6789-7abc-8123-456789abcdef` |
| Primary key `users.id` and foreign key `posts.authorId` | The same UUID in PostgreSQL `UUID` or MySQL `BINARY(16)` storage |

A post uses the `post:` prefix, so posts and users have distinct public IDs even if their raw UUIDs happen to match. [Foreign key examples](../packages/migration/README.md#foreign-keys)

## Define the entity and query

`gql.globalId("User", "user")` uses the first argument to name the GraphQL scalar `UserID` and the second to set its public prefix. Use the same definition for the entity output field and query input.

```ts
import { column, table } from "@kataori/db/schema";
import { createKataori, entityFromTable, gql } from "@kataori/entity";

const users = table("users", {
  id: column.uuidv7(), // Use uuidv4() for a random UUID.
  name: column.varchar(100),
}, { primaryKey: ["id"] });

const UserID = gql.globalId("User", "user");
const User = entityFromTable("User", users, ["id", "name"])
  .globalId("id", UserID)
  .write({ create: (data: { id?: string; name: string }) => data })
  .defaultSelection(["id", "name"])
  .build();

// Pass the app's @kataori/db connection as the client.
export function createApp(client: import("@kataori/entity").ClientSource) {
  const app = createKataori({ entities: { User }, types: [UserID], client });
  app.query("user", {
    type: gql.type("User", false, true),
    args: { id: gql.type(UserID) },
    resolve: ({ params, runner }) => runner("User").findById(params.id),
  });
  app.mutation("createUser", {
    type: gql.type("User"),
    args: { name: gql.type("String") },
    resolve: async ({ args, runner }) => {
      const id = users.columns.id.generate();
      await runner("User").create({ data: { id, name: args.name } });
      return runner("User").findByIdOrThrow(id);
    },
  });
  return app;
}
```

When the create mapper omits the ID, the entity generates a UUID for each insert. It validates an explicit UUID and stores it in lowercase. Nested creates can pass a generated parent UUID into the child's foreign key. Use `column.uuid()` for references and other columns without automatic generation.

When you need the new UUID immediately, call `.generate()` before insertion and pass the value in, as in the mutation above. `create()` returns a database command response and does not return the UUID as `insertId`. Generation happens in application code. Supply an ID in raw SQL INSERTs.

## Look up a user by public ID

The client can pass the `id` returned by `createUser` directly to the following query.

```graphql
query GetUser($id: UserID!) {
  user(id: $id) { id name }
}
```

Example variables

```json
{ "id": "user:01912345-6789-7abc-8123-456789abcdef" }
```

If the user exists, `user.id` contains the same public ID. GraphQL rejects a `post:` ID before invoking the resolver. Operation `decode`, `check`, and `guards` receive the value after scalar conversion. Use `check` for operation-specific UUID format rules and `guards` for permission to access the row.

## Work with public IDs

To expose a BIGINT key as `ord_9007199254740993`, define `const OrderID = gql.bigintId("Order", "ord")`. Use `OrderID` for input and output. The resolver receives the decimal digits as a string. `OrderID.decode(input)` also works outside GraphQL. [BIGINT scalar example](../packages/entity/README.md#expose-bigint-as-ord_9007199254740993)

- `.globalId("id", UserID)` exposes an existing scalar field as a GraphQL ID while preserving the runner field, primary key, and stored value.
- `globalId.encode("user", rawId)` builds a public ID from a string, safe integer, or bigint.
- `globalId.decode(input, "user")` validates the format and expected prefix and returns the raw ID as a string. It rejects malformed IDs and other types.
- `globalId.parse(input)` returns `{ prefix, id }` for generic routing. The caller must authorize access to the target entity.

Choose a unique, stable prefix per resource. Renaming the type to `gql.globalId("Account", "user")` preserves existing `user:<uuid>` IDs. Prefixes start with a lowercase ASCII letter and can contain lowercase letters, digits, `_`, or `-`. The encoder percent-encodes characters such as `:` and `/` in a local ID. Use scopes and guards to authorize row access.

## Uniqueness and storage

UUID v4 and v7 use cryptographically secure randomness to make collisions unlikely. Use a primary key or unique index to reject duplicates within a table. A global ID distinguishes a prefix and raw ID pair. It does not enforce a database uniqueness constraint across tables or services. [RFC 9562](https://www.rfc-editor.org/rfc/rfc9562.html#section-6.8)

- Use `UUID` on PostgreSQL and `BINARY(16)` on MySQL. Both expose UUID strings to the app. In raw MySQL SQL, look up an ID with `WHERE id = UUID_TO_BIN(?, 0)` and display it with `SELECT BIN_TO_UUID(id, 0)`.
- Validation requires the standard hyphenated format, versions 1–8, and the RFC variant. It normalizes to lowercase and rejects Nil and Max UUIDs as IDs.
- Version 7 combines a 48-bit Unix timestamp in milliseconds with 74 random bits. It does not guarantee monotonic order within a millisecond or after the clock moves backward.
- Snapshots omit the v4/v7 generation policy. Changing only the policy produces no migration SQL.

Run `yarn playground:uuid` to see generated UUIDs and type-specific public IDs without a database.
