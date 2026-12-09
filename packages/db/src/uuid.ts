import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseDialect } from "./dialect.js";

/** Canonical UUID text; reject non-RFC variants and unsafe implicit conversions. */
export function parseUuid(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value,
    )
  )
    throw new TypeError("Invalid UUID");
  return value.toLowerCase();
}

/** Decode the native MySQL BINARY(16) result in RFC byte order. */
export function decodeUuid(value: unknown): string {
  if (!Buffer.isBuffer(value)) return parseUuid(value);
  if (value.length !== 16) throw new TypeError("Invalid UUID byte length");
  return parseUuid(formatUuid(value));
}

function formatUuid(bytes: Buffer): string {
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function encodeUuid(
  value: unknown,
  dialect: DatabaseDialect,
): string | Buffer {
  const id = parseUuid(value);
  return dialect === "mysql" ? Buffer.from(id.replaceAll("-", ""), "hex") : id;
}

export const uuid = {
  v4: (): string => randomUUID(),
  /** RFC 9562: 48-bit Unix milliseconds plus 74 cryptographically random bits.
   * Time-ordered across different milliseconds, not monotonic within a millisecond or clock rollback.
   */
  v7: (): string => {
    const timestamp = Date.now();
    if (
      !Number.isSafeInteger(timestamp) ||
      timestamp < 0 ||
      timestamp > 0xffffffffffff
    )
      throw new Error("UUID v7 timestamp must fit in 48 bits");
    const bytes = randomBytes(16);
    bytes.writeUIntBE(timestamp, 0, 6);
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    return formatUuid(bytes);
  },
};
