import { column, table } from "@kataori/db/schema";
import { entityFromTable } from "@kataori/entity";
import { generateMigration } from "@kataori/migration";

const dialect = process.argv[2] ?? "mysql";
if (dialect !== "mysql" && dialect !== "postgres")
  throw new Error("Choose mysql or postgres");
const initial = table(
  "users",
  { id: column.bigint().autoIncrement(), name: column.varchar(50) },
  { primaryKey: ["id"] },
);
const first = generateMigration({ dialect, tables: [initial] });
console.log("-- Initial schema\n" + first.sql);
const users = table(
  "users",
  {
    ...initial.columns,
    name: column.varchar(100),
    email: column.varchar(255).nullable(),
  },
  {
    primaryKey: ["id"],
    indexes: { users_email: { columns: ["email"], unique: true } },
  },
);
const next = generateMigration({
  dialect,
  tables: [users],
  previous: first.snapshot,
});
console.log("-- Migration after editing the table definition\n" + next.sql);
console.log("-- Review warnings", next.warnings);
const User = entityFromTable("User", users, ["id", "name"])
  .defaultSelection(["id", "name"])
  .build();
console.log("-- Entity fields", Object.keys(User.fields));
// No database connection is opened. Entity fields and physical columns are independent.
