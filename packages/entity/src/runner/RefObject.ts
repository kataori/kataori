export type KataoriRefObject = {
  __kataori: "ref";
  current: unknown;
};

export function makeRefObject(): KataoriRefObject {
  return {
    __kataori: "ref",
    current: null,
  };
}

export function isRefObject(
  obj: Record<string, unknown>,
): obj is KataoriRefObject {
  return obj.__kataori === "ref";
}
