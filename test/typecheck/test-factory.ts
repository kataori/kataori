import type { TransactionExecutor } from "@kataori/db";
import { column, table } from "@kataori/db/schema";
import { createTestFactory, insertWithChildren } from "@kataori/entity/testing";
import { createTestFactory as seedFactory } from "@kataori/migration/testing";

const users = table("users", {
  id: column.integer(),
  name: column.text(),
  age: column.integer().nullable(),
});
const user = createTestFactory(users, (n) => ({ name: "User " + n }));
const name: string = user.build().name;
const age: number | null = user.buildMany(2)[0].age;
void [name, age];
// @ts-expect-error age must be a number or null
user.build({ age: "1" });
// @ts-expect-error overrides must use physical column names
user.build({ userName: "Ada" });
// @ts-expect-error factory defaults must match the declared types
seedFactory(users, () => ({ id: "7" }));

declare const tx: TransactionExecutor;
const child = seedFactory(
  table(
    "posts",
    { title: column.text(), owner: column.integer() },
    {
      foreignKeys: {
        user: {
          columns: ["owner"],
          references: { table: "users", columns: ["id"] },
        },
      },
    },
  ),
);
async function relatedTypes() {
  const pair = await insertWithChildren(tx, {
    parent: user,
    children: child,
    values: { age: 18 },
    rows: [{ title: "test" }],
  });
  const typed: [number, string] = [pair.parent.id, pair.children[0].title];
  // @ts-expect-error the child row has no parent-only columns
  void pair.children[0].age;
  await insertWithChildren(tx, {
    parent: user,
    children: child,
    // @ts-expect-error parent overrides retain column types
    values: { id: "one" },
    rows: [],
  });
  await insertWithChildren(tx, {
    parent: user,
    children: child,
    // @ts-expect-error child overrides retain column types
    rows: [{ title: 1 }],
  });
  return typed;
}
void relatedTypes;
