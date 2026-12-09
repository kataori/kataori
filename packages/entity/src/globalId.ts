const typeName = /^[_A-Za-z][_0-9A-Za-z]*$/;
const maxLength = 4096;
export function assertGlobalIdType(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    !typeName.test(value) ||
    value.startsWith("__") ||
    value.length > 255
  )
    throw new TypeError("Invalid global ID type");
}
function localId(value: unknown): string {
  if (typeof value === "number" && !Number.isSafeInteger(value))
    throw new TypeError("Global ID numbers must be safe integers");
  if (!["string", "number", "bigint"].includes(typeof value))
    throw new TypeError("Global ID requires a string or integer ID");
  const result = String(value);
  if (!result || result.length > maxLength)
    throw new TypeError("Invalid global ID value");
  return result;
}
export function assertGlobalIdPrefix(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_-]{0,254}$/.test(value))
    throw new TypeError("Invalid global ID prefix");
}

function encode(prefix: string, id: string | number | bigint): string {
  assertGlobalIdPrefix(prefix);
  const value = `${prefix}:${encodeURIComponent(localId(id))}`;
  if (value.length > maxLength) throw new TypeError("Global ID is too long");
  return value;
}
function parse(value: unknown): { prefix: string; id: string } {
  if (typeof value !== "string" || value.length > maxLength)
    throw new TypeError("Invalid global ID");
  const separator = value.indexOf(":");
  if (separator <= 0) throw new TypeError("Invalid global ID");
  const prefix = value.slice(0, separator);
  assertGlobalIdPrefix(prefix);
  const encoded = value.slice(separator + 1);
  let id: string;
  try {
    id = decodeURIComponent(encoded);
  } catch {
    throw new TypeError("Invalid global ID");
  }
  if (!id || encodeURIComponent(id) !== encoded)
    throw new TypeError("Non-canonical global ID");
  return { prefix, id };
}
/** Compare canonical decimals as strings to preserve the full signed BIGINT range. */
export function isBigintId(value: unknown): value is string {
  const max = "9223372036854775807";
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max.length &&
    (value.length === 1 || value[0] !== "0") &&
    !/[^0-9]/.test(value) &&
    (value.length < max.length || value <= max)
  );
}

/** Public GraphQL identifiers with stable resource prefixes. */
export const globalId = {
  encode,
  parse,
  /** Always validate the expected resource prefix at input boundaries. */
  decode(value: unknown, expectedPrefix: string): string {
    assertGlobalIdPrefix(expectedPrefix);
    const result = parse(value);
    if (result.prefix !== expectedPrefix)
      throw new TypeError(`Expected ${expectedPrefix} global ID`);
    return result.id;
  },
};
