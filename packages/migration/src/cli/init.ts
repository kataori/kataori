import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { defaultConfigName } from "./loadConfig.js";

export async function initConfig(file = defaultConfigName, dialect = "mysql") {
  if (dialect !== "mysql" && dialect !== "postgres")
    throw new Error("Migration dialect must be mysql or postgres");
  if (!/\.(?:m?ts|m?js)$/.test(file))
    throw new Error("init requires a .ts, .mts, .js or .mjs config path");
  const filename = path.resolve(file);
  const contents = `import { column, table } from "@kataori/db/schema";
import { defineMigrationConfig } from "@kataori/migration";
// import { ${dialect === "mysql" ? "MysqlClient" : "PostgresClient"} } from "@kataori/db/${dialect}";

// Share these physical table definitions with entityFromTable in your app.
export const users = table("users", {
  id: column.uuidv7(),
  name: column.varchar(100),
}, { primaryKey: ["id"] });

export default defineMigrationConfig({
  dialect: "${dialect}",
  // Install ${dialect === "mysql" ? "mysql2" : "pg"}, then configure a fresh client for migrate/status:
  // connect: () => new ${dialect === "mysql" ? "MysqlClient({ host: process.env.DB_HOST, user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME })" : "PostgresClient({ connectionString: process.env.DATABASE_URL })"},
  tables: [users], // Include every managed table; omitted tables are treated as removed.
  outDir: "./migrations", // Relative to this config file, reserved for generated history.
});
`;
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, contents, { flag: "wx" });
  return filename;
}
