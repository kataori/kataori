import type { DatabaseDialect } from "@kataori/db";
import type {
  ColumnDefinition,
  ForeignKeyDefinition,
  IndexDefinition,
  MysqlTextOptions,
} from "@kataori/db/schema";

export type TableSnapshot = MysqlTextOptions & {
  readonly name: string;
  readonly columns: Readonly<Record<string, ColumnDefinition>>;
  readonly primaryKey: readonly string[];
  readonly checks?: Readonly<Record<string, string>>;
  readonly foreignKeys: Readonly<Record<string, ForeignKeyDefinition>>;
  readonly indexes: Readonly<Record<string, IndexDefinition>>;
};
export type SchemaSnapshot = {
  readonly version: 1;
  readonly dialect: DatabaseDialect;
  readonly tables: readonly TableSnapshot[];
};
export type MigrationPlan = {
  readonly statements: readonly string[];
  readonly sql: string;
  readonly warnings: readonly string[];
  readonly destructive: boolean;
  readonly snapshot: SchemaSnapshot;
};
