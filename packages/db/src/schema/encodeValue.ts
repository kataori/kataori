import type { SqlValueType } from "../connectors/dbClient.js";
import type { DatabaseDialect } from "../dialect.js";
import type { ColumnDefinition } from "../schema.js";
import { encodeUuid } from "../uuid.js";

/** Serialize a decoded column value for a scalar SQL parameter. */
export function encodeValue(
  definition: ColumnDefinition,
  value: unknown,
  dialect: DatabaseDialect,
): SqlValueType | Buffer {
  if (value === null && definition.nullable) return null;
  if (definition.kind === "uuid") return encodeUuid(value, dialect);
  if (definition.kind === "jsonb") return JSON.stringify(value);
  if (definition.kind === "array") {
    const json = definition.element?.kind === "jsonb";
    const fields = (value as unknown[]).map((item) => {
      const text = json ? JSON.stringify(item) : String(item);
      return '"' + text.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"';
    });
    return "{" + fields.join(",") + "}";
  }
  return value as SqlValueType;
}
