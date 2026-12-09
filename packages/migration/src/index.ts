export {
  defineMigrationConfig,
  type MigrationConfig,
  type MigrationSeed,
} from "./config.js";
export { dumpDatabaseSchema } from "./exec/dumpDatabaseSchema.js";
export { generateErDiagram } from "./generateErDiagram.js";
export { generateMigration } from "./generateMigration.js";
export { generateSchemaDoc } from "./generateSchemaDoc.js";
export {
  createSnapshot,
  parseSnapshot,
  serializeSnapshot,
} from "./snapshot.js";
export type { MigrationPlan, SchemaSnapshot, TableSnapshot } from "./types.js";
