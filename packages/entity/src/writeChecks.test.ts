import { vi } from "vitest";
import { EntityBuilder } from "./builder/EntityBuilder.js";
import { gql } from "./builder/gql.js";
import { checkWriteValues } from "./writeChecks.js";

test("batched and concurrent checks share the locked row and return isolated named values", async () => {
  const stored = { maximum: 10, minimum: 100, timestamp: new Date(0) };
  const load = vi.fn(async () => stored);
  const entity = new EntityBuilder("Rate", "rates", "id")
    .addColumn("minimum", gql.type("Int"), Number, {
      check: async (_value, { getValues }) => {
        const [bounds, dates] = await Promise.all([
          getValues("minimum", "maximum"),
          getValues("timestamp"),
        ]);
        expect(bounds).toEqual({ minimum: null, maximum: 10 });
        expect(dates.timestamp).toBeInstanceOf(Date);
        (dates.timestamp as Date).setTime(1000);
        return true;
      },
    })
    .check(async (_values, { getValues }) => {
      const { timestamp } = await getValues("timestamp");
      expect(timestamp).toEqual(new Date(0));
      return true;
    })
    .build();
  await checkWriteValues(entity, { minimum: null }, "update", undefined, load);
  expect(load).toHaveBeenCalledTimes(1);
  expect(stored.timestamp.getTime()).toBe(0);
});
