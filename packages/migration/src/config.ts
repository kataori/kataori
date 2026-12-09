import type {
  DatabaseDialect,
  DBClient,
  TransactionExecutor,
} from "@kataori/db";
import type { Table } from "@kataori/db/schema";
import { historyTable } from "./exec/ledger.js";

export type MigrationSeed = {
  readonly name: string;
  readonly run: (tx: TransactionExecutor) => Promise<void>;
};

export type MigrationConfig<
  Tables extends readonly Table[] = readonly Table[],
> = {
  dialect: DatabaseDialect;
  /** All tables managed by this migration history. */
  tables: Tables;
  /** Relative to the config file. Defaults to ./migrations. */
  outDir?: string;
  /** Existing legacy migration ledger to keep outside the managed schema. */
  legacyHistoryTable?: string;
  /** Executed in array order only by the seed command. */
  seeds?: readonly MigrationSeed[];
  /** Fresh client owned and released by database commands. */
  connect?: () => DBClient | Promise<DBClient>;
};

export function defineMigrationConfig<const Tables extends readonly Table[]>(
  config: MigrationConfig<Tables>,
): MigrationConfig<Tables> {
  return config;
}

export function validateConfig(value: unknown): MigrationConfig {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Migration config must default-export an object");
  const config = value as Record<string, unknown>;
  if (
    Object.keys(config).some(
      (key) =>
        ![
          "dialect",
          "tables",
          "outDir",
          "connect",
          "seeds",
          "legacyHistoryTable",
        ].includes(key),
    )
  )
    throw new Error("Unknown migration config option");
  if (config.dialect !== "mysql" && config.dialect !== "postgres")
    throw new Error("Migration dialect must be mysql or postgres");
  if (!Array.isArray(config.tables))
    throw new Error("Migration tables must be an array of all managed tables");
  if (
    config.outDir !== undefined &&
    (typeof config.outDir !== "string" || !config.outDir.trim())
  )
    throw new Error("Migration outDir must be a non-empty path");
  if (config.legacyHistoryTable !== undefined) {
    const name = config.legacyHistoryTable;
    if (
      typeof name !== "string" ||
      !name.trim() ||
      name.toLowerCase() === historyTable
    )
      throw new Error(
        "legacyHistoryTable must name a separate legacy history table",
      );
    if (
      config.tables.some(
        (item) => item?.name?.toLowerCase() === name.toLowerCase(),
      )
    )
      throw new Error("legacyHistoryTable cannot be a managed table");
  }
  if (config.connect !== undefined && typeof config.connect !== "function")
    throw new Error("Migration connect must be a client factory");
  if (config.seeds !== undefined) {
    if (!Array.isArray(config.seeds))
      throw new Error("Migration seeds must be an array");
    const names = new Set<string>();
    for (const seed of config.seeds) {
      if (
        !seed ||
        typeof seed.name !== "string" ||
        !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(seed.name) ||
        typeof seed.run !== "function"
      )
        throw new Error("Each seed requires a name and a run function");
      if (names.has(seed.name)) throw new Error("Duplicate seed: " + seed.name);
      names.add(seed.name);
    }
  }
  return config as MigrationConfig;
}
