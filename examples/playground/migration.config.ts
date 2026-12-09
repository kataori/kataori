import { column, table } from "@kataori/db/schema";
import { defineMigrationConfig } from "@kataori/migration";

// Change these columns, then run generate again to inspect the resulting SQL.
export const users = table(
  "users",
  { id: column.uuidv7(), name: column.varchar(100) },
  { primaryKey: ["id"] },
);

export default defineMigrationConfig({
  dialect: "postgres",
  tables: [users],
  outDir: "../../build/playground-migrations",
});
