export type PlaygroundContext = { tenantId: number };

export function parseContext(value: unknown): PlaygroundContext {
  if (
    !value ||
    typeof value !== "object" ||
    !("tenantId" in value) ||
    typeof value.tenantId !== "number" ||
    !Number.isSafeInteger(value.tenantId) ||
    value.tenantId <= 0
  ) {
    throw new Error("tenantId must be a positive safe integer");
  }
  return { tenantId: value.tenantId };
}
