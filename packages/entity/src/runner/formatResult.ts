import { isRefObject, type KataoriRefObject } from "./RefObject.js";

export function formatResult(
  o: Record<string, unknown | Map<string, unknown>>,
) {
  Object.keys(o).forEach((key) => {
    if (o[key] instanceof Map) {
      o[key] = (
        Array.from((o[key] as Map<string, unknown>).values()) as Record<
          string,
          unknown
        >[]
      ).map(formatResult);
    } else if (typeof o[key] === "object") {
      if (isRefObject(o[key] as Record<string, unknown>)) {
        o[key] = (o[key] as KataoriRefObject).current;
      }
      o[key] = formatResult(o[key] as Record<string, unknown>);
    }
  });
  return o;
}
