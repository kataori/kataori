import { vi } from "vitest";
import {
  createKataori,
  createQueryRunner,
  EntityBuilder,
  gql,
} from "./index.js";

const User = new EntityBuilder("User", "users", "id")
  .addColumn("id", gql.type("Int"), Number)
  .defaultSelection(["id"])
  .build();
const client = () => ({
  rawQuery: vi.fn().mockResolvedValue([[1]]),
  rawCommand: vi.fn(),
});

test("schema-only construction works but database operations require an explicit client", async () => {
  const runner = createQueryRunner({ User });
  expect(runner("User").select(["id"])).toEqual(["id"]);
  await expect(runner("User").findById(1)).rejects.toThrow(
    "No database client configured",
  );
  const app = createKataori({ entities: { User } });
  expect(
    app.entityQuery("users", { entity: "User" }).build().schema,
  ).toBeDefined();
  await expect(app.run({}, () => app.getClient())).rejects.toThrow(
    "No database client configured",
  );
  await expect(
    app.run({}, () => app.transaction(async () => undefined)),
  ).rejects.toThrow("No database client configured");
});

test("client overrides work without a default and do not mutate the runner", async () => {
  const runner = createQueryRunner({ User });
  const db = client();
  await expect(runner("User").withClient(db).findById(1)).resolves.toEqual({
    id: 1,
  });
  await expect(runner("User").findById(1)).rejects.toThrow(
    "No database client configured",
  );
  const app = createKataori({ entities: { User } });
  await expect(
    app.run({}, () =>
      app.runner
        .withClient(async () => db)("User")
        .findById(1),
    ),
  ).resolves.toEqual({ id: 1 });
});
