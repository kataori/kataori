# Testing Kataori

Run these commands from the repository root.

| Command | Coverage |
| --- | --- |
| `yarn build` | ESM, CommonJS, and type declarations for the db, entity, and migration libraries (the CLI ships as executable JavaScript) |
| `yarn test` | Workspace unit tests and coverage |
| `yarn test:typecheck` | Unit tests, type inference examples, integration tests, and example types |
| `yarn test:boundaries` | Workspace dependency direction |
| `yarn test:integration` | MySQL, PostgreSQL, Redis, and the playground |
| `yarn test:package` | Tarballs, GraphQL 16/17, ESM, CommonJS, CLI, and single-file distribution |

After `yarn build`, use dedicated MySQL, PostgreSQL, and Redis instances. The database accounts must be able to create and drop temporary databases. To run on the host with the default Compose ports:

```sh
docker compose up -d db postgres redis
yarn test:integration
```

The host defaults are MySQL at `127.0.0.1:3308`, PostgreSQL at `127.0.0.1:5433`, and Redis at `redis://127.0.0.1:6379`. Override them with `TEST_DB_HOST`, `TEST_DB_PORT`, `TEST_PG_HOST`, `TEST_PG_PORT`, and `TEST_REDIS_URL`. For example, if you set Compose's `POSTGRES_PORT` to 5434, run `TEST_PG_PORT=5434 yarn test:integration`.

Inside the Compose `dev` container, run `yarn test:integration` directly. Compose sets the test variables to use service names and internal ports. Run `docker compose up -d dev` from the host to apply changed environment settings before entering the container.

`yarn test:package` rebuilds distribution artifacts. Run it separately from other builds.

## Benchmark aggregate lists by tenant

Run `yarn tsx test/bench/tenant-aggregate-pages.ts mysql` or replace `mysql` with `postgres`. Use the integration tests' `TEST_DB_*` and `TEST_PG_*` settings. The benchmark creates and drops a dedicated database containing three tenants with 8,000, 1,800, and 200 orders and ten lines per order. At concurrency 1, 4, and 8 it uses a pool to run 240 requests each, fetching pages of 20 orders by highest amount with line counts. Requests are divided equally among tenants and between first and second pages. Output includes per-tenant p50 and p95 in milliseconds and combined requests per second.

To test production-like conditions, pass a JSON path after the database type. For example, save the following as `peak.json` and run `yarn tsx test/bench/tenant-aggregate-pages.ts mysql peak.json`. Substitute `postgres` for PostgreSQL.

```json
{
  "orders": [16000, 3600, 400],
  "requests": [700, 200, 100],
  "concurrency": [8, 16],
  "targetP95ms": 100
}
```

Corresponding entries in `orders` and `requests` describe the same tenant. Specify at least 40 orders and two requests per tenant to cover two 20-order pages. At each concurrency, requests are mixed according to the specified proportions and alternate first and second pages per tenant. For sorted response times, p95 is the `ceil(count × 0.95)`th sample. `passed` is true if the unrounded p95 is at most `targetP95ms`. Timing spans the full `fetchCursorPage` call from one application process, including pool waits.

On December 6, 2026, we ran this provisional profile three times each on local MySQL 8.4.11 and PostgreSQL 16.15. Each order had ten lines. Each run made 1,000 requests per concurrency, totaling 12,000 requests. The table shows the highest run p95 in milliseconds and, in parentheses, how many runs met 100 ms.

| Database | Concurrency | 16,000 orders · 70% | 3,600 orders · 20% | 400 orders · 10% |
| --- | ---: | ---: | ---: | ---: |
| MySQL | 8 | 108.7（2/3） | 29.6（3/3） | 6.1（3/3） |
| MySQL | 16 | 362.1（0/3） | 197.2（2/3） | 143.2（2/3） |
| PostgreSQL | 8 | 71.7（3/3） | 18.8（3/3） | 8.2（3/3） |
| PostgreSQL | 16 | 113.3（0/3） | 52.2（3/3） | 41.2（3/3） |

Production tenant sizes, traffic shares, and response-time targets have yet to be confirmed. Replace the JSON profile with operational values and rerun when available.

### Aggregate-filtered pagination p95 and execution plans

Pass the following profile to compare orders with at least three paid lines (80% qualify) and ten paid lines (10%). Each order has ten lines with paid counts distributed uniformly from one to ten. Both conditions return 20 orders by highest amount and the total line count for display.

```json
{
  "orders": [16000, 3600, 400],
  "requests": [280, 80, 40],
  "concurrency": [8, 16],
  "targetP95ms": 100,
  "paidCountMinimums": [3, 10],
  "aggregatePageStrategy": "childIndex",
  "explain": true,
  "timingBreakdown": true
}
```

`paidCountMinimums` reports separate first- and second-page p95 values per threshold, tenant, and concurrency. During warm-up, `explain: true` records SQL and the measured execution plan for each page of the largest tenant as JSON lines. Plan collection time is excluded from p95.

These results predate indexed candidate searches with aggregate filters (`8a65d1c`). On December 8, 2026, we ran each database three times for 9,600 requests total. The table gives the median and range of run p95 values for the largest tenant. Per condition and run, each page had 140, 40, and 20 samples for the respective tenants. The provisional target was 100 ms. [Comparison after the change](#measured-childindex-performance-with-an-aggregate-filter)

| Database | Orders | Qualifying | Concurrency | First page median p95 (range, ms) | Second page median p95 (range, ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| mysql | 16000 | 80% | 8 | 163.7（162.0–206.9） | 157.4（149.7–200.8） |
| mysql | 16000 | 80% | 16 | 303.6（294.7–354.8） | 300.0（299.5–353.5） |
| mysql | 16000 | 10% | 8 | 85.2（84.5–103.3） | 85.1（85.0–96.3） |
| mysql | 16000 | 10% | 16 | 197.1（193.6–206.0） | 198.8（190.2–210.9） |
| postgres | 16000 | 80% | 8 | 77.1（66.5–91.5） | 73.8（68.9–77.6） |
| postgres | 16000 | 80% | 16 | 144.9（137.9–178.0） | 142.5（135.7–183.5） |
| postgres | 16000 | 10% | 8 | 61.9（60.3–66.8） | 64.2（63.5–67.1） |
| postgres | 16000 | 10% | 16 | 133.7（132.3–137.9） | 137.7（133.8–139.1） |

<details>
<summary>Tenant p95 for 3,600 and 400 orders</summary>

| Database | Orders | Qualifying | Concurrency | First page median p95 (range, ms) | Second page median p95 (range, ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| mysql | 3600 | 80% | 8 | 39.0（38.1–62.2） | 45.7（41.0–60.1） |
| mysql | 3600 | 80% | 16 | 137.3（129.7–180.2） | 132.6（130.9–169.1） |
| mysql | 3600 | 10% | 8 | 25.1（23.9–27.1） | 27.3（27.2–28.7） |
| mysql | 3600 | 10% | 16 | 92.6（88.1–98.4） | 89.6（83.6–92.3） |
| mysql | 400 | 80% | 8 | 8.9（8.2–22.3） | 6.4（6.2–16.1） |
| mysql | 400 | 80% | 16 | 104.8（99.4–132.8） | 128.9（104.8–137.8） |
| mysql | 400 | 10% | 8 | 4.0（3.7–7.3） | 3.2（2.7–3.3） |
| mysql | 400 | 10% | 16 | 69.0（63.3–77.0） | 72.4（71.5–76.6） |
| postgres | 3600 | 80% | 8 | 21.5（19.5–22.9） | 22.6（18.9–24.1） |
| postgres | 3600 | 80% | 16 | 68.2（65.2–73.1） | 69.3（56.7–70.2） |
| postgres | 3600 | 10% | 8 | 16.4（15.3–19.8） | 17.8（17.3–23.4） |
| postgres | 3600 | 10% | 16 | 57.2（56.3–62.5） | 55.4（55.2–64.2） |
| postgres | 400 | 80% | 8 | 5.9（5.5–6.3） | 4.9（3.5–5.2） |
| postgres | 400 | 80% | 16 | 52.6（47.1–64.1） | 52.1（49.2–54.8） |
| postgres | 400 | 10% | 8 | 3.1（3.1–3.9） | 4.7（2.5–6.1） |
| postgres | 400 | 10% | 16 | 45.4（38.5–50.9） | 46.9（46.1–55.3） |

</details>

Both databases ran 16,000 paid-count index lookups on each of pages one and two. Moving from 80% to 10% selectivity reduced maxima computed from 12,800 to 1,600 orders. At `8a65d1c`, MySQL used standard aggregation under an aggregate filter even when `childIndex` was requested, reading ten amount-index entries per qualifying order. PostgreSQL obtained each maximum with one reverse amount-index lookup. Both calculated display counts for only the 20 returned orders.

### Measured childIndex performance with an aggregate filter

On December 8, 2026, we compared page latency on MySQL and PostgreSQL at concurrency 16 using `29764b6`. We set `concurrency` to `[16]` in the profile above and ran `standard` and `childIndex` three times each, totaling 9,600 requests. Both had the same indexes and sorted by descending maximum, NULL last. Values are median run p95 in milliseconds.

| Database | Orders | Qualifying | First standard | First childIndex | Second standard | Second childIndex |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| MySQL | 16000 | 80% | 286.4 | 20.4 | 285.3 | 22.5 |
| MySQL | 16000 | 10% | 197.8 | 185.6 | 195.0 | 195.9 |
| PostgreSQL | 16000 | 80% | 128.9 | 11.6 | 133.1 | 12.1 |
| PostgreSQL | 16000 | 10% | 135.3 | 131.7 | 139.6 | 132.0 |

At 80% selectivity, 512 lines yielded the required 21 orders including lookahead, and even the largest tenant met 100 ms. At 10%, too few candidates triggered the standard path within the same SQL statement. The largest tenant exceeded 100 ms p95.

### Measure connection acquisition and SQL round trips separately

Add `"timingBreakdown": true` to the load profile and rerun the same command. Each page records when the pool receives an acquisition request, when it hands out a connection, and when `rawQuery` finishes. The benchmark also verifies one acquisition and one SQL statement per page.

| JSONL field | Measurement |
| --- | --- |
| `poolAcquireP95ms` | From driver request to receipt of a connection, including pool waits and any new connection setup. |
| `sqlRoundTripP95ms` | From receipt of the connection until results reach the app, including database processing, transport, and driver conversion. |
| `slowest5pct` | Selects each tenant's slowest 5% by total response time and reports acquisition and SQL round-trip shares for those same requests. The rest includes Entity construction and hydration. |

Different requests may determine each interval's p95. Use `slowest5pct` to identify which interval dominates slow pages.

In three runs per database with the provisional profile, acquisition p95 was below 0.1 ms at concurrency 8 on both databases. At concurrency 16 for the 400-order tenant, acquisition accounted for 93.9–95.4% of total time among the slowest 5% on MySQL and 94.2–95.0% on PostgreSQL. For 16,000 orders, SQL round trips accounted for 74.0–75.9% and 74.5–75.4% respectively. Both pools were capped at ten connections.

### MySQL highest-amount pagination experiment

We tested a 20-order list joining orders and lines by `order_id` and sorting by `MAX(amount) DESC, orders.id DESC`. In addition to `(order_id, amount)`, we added `(amount, order_id)` on lines and scanned up to 512 from the cursor boundary in amount order. Each candidate line is checked as the representative maximum for its order. If 21 tenant orders including lookahead are confirmed, they form the page. Otherwise the same SQL falls back to the original aggregate. No precomputed aggregate storage is needed.

We ran the original and prototype SQL three times each under the provisional profile. Full-page p95 ranges at concurrency 16 are in milliseconds.

| Orders | Original | Prototype |
| ---: | ---: | ---: |
| 16000 | 191.0–208.1 | 15.4–17.3 |
| 3600 | 86.6–100.3 | 45.1–48.0 |
| 400 | 68.1–77.1 | 18.3–21.1 |

At concurrency 8 for 400 orders, the original took 4.0–5.4 ms and the prototype 9.8–11.8 ms. Candidate search overhead disadvantaged small tenants under lighter load.

The table records the MySQL 8.4 prototype. To benchmark the current implementation, add `"aggregatePageStrategy": "childIndex"` to the profile. The current benchmark creates the same composite indexes on both databases when `childIndex` is selected or aggregate filters are compared. The default is `standard`. Measure index maintenance overhead and benefits with your actual tenant distribution and line density. [Entity configuration example](../packages/entity/README.md#accelerate-highest-amount-pages-with-a-child-index)

## Compare Entity read performance

`entity-hydration.ts` measures hydration of database rows separately from complete operations including query construction. Bundle the same benchmark for each implementation and pass the bundles to `compare-entity-hydration.mjs`. It runs three trials per case in fresh Node processes and checks SQL and result hashes for equality. The following runs the current implementation alone. Put output inside the repository so workspace dependencies resolve.

```sh
mkdir -p _logs/entity-bench
yarn esbuild test/bench/entity-hydration.ts --bundle --platform=node --packages=external --format=esm --outfile=_logs/entity-bench/current.mjs
node --expose-gc _logs/entity-bench/current.mjs to-one hydrate
```

Cases are `small`, `wide`, `mixed`, `custom`, `to-one`, and `composite`, with `hydrate` and `full` measurement intervals. Build the same benchmark against the old source as `before.mjs` to compare using the following command.

```sh
node test/bench/compare-entity-hydration.mjs _logs/entity-bench/{before,current}.mjs
```

For real database comparisons, build the versions of `@kataori/db` and `@kataori/entity` under test and run `yarn tsx test/bench/entity-relations.ts mysql` or `postgres` with integration test environment settings. It creates and drops a dedicated database and compares JOIN against per-branch batching for the same aggregate cursor page. Output includes elapsed time, SQL, rows fetched, and decoded JSON bytes. [PERF01–06 results](../docs/entity-performance.md)

## Compare deep pages, count predicates, and batch ID lookups

Use the integration test connection settings. Each command creates a uniquely named temporary database and drops it afterward.

```sh
yarn build:db && yarn build:entity
yarn tsx test/bench/entity-query-shapes.ts mysql > mysql.jsonl
yarn tsx test/bench/entity-query-shapes.ts postgres > postgres.jsonl
```

- **Aggregate pagination** uses two tenants with 2,200 orders each, normally six lines, some with 600, and one out-of-scope line per order. It reads 50 pages of 20, checks order and values against independent calculations, and compares strategy cursors. It separately queries actual SQL candidate counts per page. Timing covers pages 1, 10, and 50 only.
- **Count predicates** compare counting every line against stopping at the third visible paid line. The benchmark also verifies display and sorting by exact counts and records both execution plans in the JSONL `plan` field.
- **Batch ID lookups** fetch 10, 100, or 500 inputs from 2,000 integer-keyed rows. The benchmark compares manual `findByIds` (parser only or column definition with input conversion), table-derived `findByIds`, normalized integer `IN`, and SQL with input ordinals. It checks input order, duplicates, gaps, out-of-scope rows, and alternative key representations, reports SQL length, and separately tests trailing spaces on `CHAR(6)`. Append `lookup` to run only this measurement.

Each strategy warms up first, then records p95 for three trials of 48 samples at concurrency four, reversing the comparison order on even trials. [Results](../docs/entity-performance.md#deep-pages-and-skewed-detail-counts)
