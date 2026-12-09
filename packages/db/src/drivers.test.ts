import { vi } from "vitest";
import { MysqlClient } from "./connectors/mysql/client.js";
import { MysqlPoolClient } from "./connectors/mysql/poolClient.js";
import { PostgresClient } from "./connectors/postgres/client.js";
import type { MysqlDriver, PostgresDriver } from "./drivers.js";
import { loadDriver } from "./loadDriver.js";

vi.mock("./loadDriver.js", () => ({
  loadDriver: vi.fn(() => {
    throw new Error("Unexpected runtime driver import");
  }),
}));

function mysqlFixture() {
  const connection = {
    query: vi.fn().mockResolvedValue([[{ value: 1 }], []]),
    execute: vi.fn().mockResolvedValue([[{ value: 1 }], []]),
    end: vi.fn(),
  };
  const driver = {
    createConnection: vi.fn().mockResolvedValue(connection),
    createPool: vi.fn().mockReturnValue(connection),
  } as unknown as MysqlDriver;
  return { driver, connection };
}
function pgFixture() {
  const pool = {
    query: vi.fn().mockResolvedValue({ rows: [{ value: 1 }] }),
    end: vi.fn(),
    on: vi.fn(),
  };
  const driver = {
    Pool: vi.fn(
      class {
        query = pool.query;
        end = pool.end;
        on = pool.on;
      },
    ),
    types: { getTypeParser: vi.fn() },
  } as unknown as PostgresDriver;
  return { driver, pool };
}

test.each([MysqlClient, MysqlPoolClient])(
  "uses the injected MySQL driver for %p without importing a module",
  async (Client) => {
    const { driver, connection } = mysqlFixture();
    const client = new Client({}, undefined, driver);
    await expect(client.rawQuery("SELECT 1")).resolves.toEqual([{ value: 1 }]);
    await expect(
      client.executeQuery({ text: "SELECT ?", values: [1] }),
    ).resolves.toEqual([{ value: 1 }]);
    await client.release();
    expect(connection.end).toHaveBeenCalled();
    expect(loadDriver).not.toHaveBeenCalled();
  },
);

test("uses the injected PostgreSQL driver for queries and type parsers", async () => {
  const { driver, pool } = pgFixture();
  const client = new PostgresClient({}, undefined, driver);
  await expect(client.rawQuery("SELECT 1")).resolves.toEqual([{ value: 1 }]);
  await client.executeQuery({ text: "SELECT $1", values: [1] });
  expect(pool.query).toHaveBeenLastCalledWith("SELECT $1", [1]);
  const options = vi.mocked(driver.Pool).mock.calls[0][0]!;
  expect(options.types!.getTypeParser(20)("9007199254740993")).toBe(
    9007199254740993n,
  );
  await client.release();
  expect(pool.end).toHaveBeenCalledTimes(1);
  expect(loadDriver).not.toHaveBeenCalled();
});
