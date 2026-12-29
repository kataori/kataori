// Defaults match the host ports published by docker-compose.yml.
export const mysqlTestPort = Number(process.env.TEST_DB_PORT ?? 3308);
export const postgresTestPort = Number(process.env.TEST_PG_PORT ?? 5433);
