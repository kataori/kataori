export { QExpr as qe } from "@kataori/db";
export { withPlayground } from "./database.js";

/** Print a named result and keep the inferred return type for further exploration. */
export async function show<Result>(
  label: string,
  run: () => Promise<Result>,
): Promise<Result> {
  const start = performance.now();
  const result = await run();
  const count = Array.isArray(result) ? ` / ${result.length}件` : "";
  console.log(
    `\n${label}${count} / ${(performance.now() - start).toFixed(1)}ms`,
  );
  console.dir(result, { depth: null, colors: process.stdout.isTTY });
  return result;
}
