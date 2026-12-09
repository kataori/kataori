import type { SerializedColumn } from "./column.js";
import type { Index } from "./index.js";
/** Physical SQL table definition shared by the entity and migration packages. */
export interface SerializedTable {
  columns: SerializedColumn[];
  primaryKey: string[];
  uniqueKeys: string[][];
  indexes: Index[];
  tableName: string;
  gqlOption?: unknown;
  virtualRelations?: unknown;
}
