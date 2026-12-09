import { createSqlRecorder } from "./sqlRecorder.js";

test("captures isolate concurrent requests, include nested SQL, and stop after completion or failure", async () => {
  const { logger, capture } = createSqlRecorder();
  logger("setup");
  let late: Promise<void>;
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const [outer, other] = await Promise.all([
    capture(async () => {
      logger("first");
      const nested = await capture(async () => {
        await Promise.resolve();
        logger("nested");
        return 17;
      });
      late = gate.then(() => logger("after"));
      return nested;
    }),
    capture(async () => {
      await Promise.resolve();
      logger("other");
    }),
  ]);
  finish();
  await late!;
  expect(outer).toEqual({
    count: 2,
    statements: ["first", "nested"],
    result: { count: 1, statements: ["nested"], result: 17 },
  });
  expect(other.statements).toEqual(["other"]);
  const error = Error("failed");
  await expect(
    capture(() => {
      logger("attempt");
      throw error;
    }),
  ).rejects.toBe(error);
  expect(await capture(() => 42)).toEqual({
    count: 0,
    statements: [],
    result: 42,
  });
});
