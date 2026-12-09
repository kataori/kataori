# Entity row hydration and relation loading benchmarks

On December 7, 2026, we compared `53c8279` with candidate implementations of `@kataori/entity` using identical inputs. We adopted PERF01–03 for row hydration, deferred the cross-request plan cache (PERF04), and kept batch loading as the default with opt-in joins (PERF05). PERF06 adds comparison benchmarks and instructions for rerunning them. [Run the benchmarks](../test/README.md#compare-entity-read-performance)

## Row hydration A/B benchmarks

We built the same benchmark at each stage using Node 24.21.0 and V8 13.6 on Linux arm64. The fixed inputs isolate individual costs. Each case, stage, and trial ran in a separate process. We rotated the starting stage across three trials, ran the empty and single-row cases 100 times each, then warmed up each case for three seconds. The table reports the median of three per-process medians (21 samples per process), and likewise for p95, in milliseconds. We compared SHA-256 hashes of SQL and hydrated results across four stages, eight cases, and three trials.

| Case | Baseline | + single input | + relation and leaf handling | + keys (adopted) | Baseline → adopted p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 4 parents × 2 columns | 0.00225 | 0.00221 | 0.00203 | 0.00123 | 0.00292 → 0.00192 |
| 4 parents × 2 columns, including plan construction | 0.00680 | 0.00691 | 0.00670 | 0.00604 | 0.00793 → 0.00707 |
| 1,500 parents × 20 standard columns | 4.078 | 3.772 | 2.604 | 2.289 | 4.572 → 3.104 |
| Same, including plan construction | 4.033 | 3.866 | 2.846 | 2.442 | 4.626 → 3.133 |
| 1,500 parents × 20 columns, half custom | 4.700 | 4.086 | 3.036 | 2.659 | 5.692 → 3.326 |
| 1,500 parents × 20 columns, all custom | 4.495 | 4.696 | 3.032 | 3.013 | 5.263 → 3.962 |
| To-one → to-many, 6,000 rows | 8.739 | 8.119 | 6.049 | 3.140 | 9.872 → 4.121 |
| Composite key, 6,000 rows → 1,500 parents | 3.251 | 2.969 | 2.628 | 1.160 | 6.058 → 1.395 |

- **PERF01 · Single input.** When the default resolver returns one physical column directly, hydration skips rebuilding its argument array and calling the resolver. The median fell from 4.078 to 3.772 ms for 20 standard columns. For the all-custom control, this change alone moved the median from 4.495 to 4.696 ms. Explicit decoders, multiple inputs, computed fields, and relations still run their resolvers.
- **PERF02 · To-one relations and leaves.** The plan records relation input positions at each level so hydration can skip scanning every field per row. A to-one relation holds its first child directly and allocates an additional Map only on seeing a different ID. A missing child yields null. Later rows accumulate children and grandchildren, and multiple distinct children still raise an error with the count. Deep hydration fell from 8.119 to 6.049 ms and retained heap growth from 3.38 to 3.14 MiB. At this intermediate stage, deep-relation p95 rose from 8.51 to 11.03 ms and median peak process RSS from 203 to 298 MiB. With all three changes, p95 reached 4.12 ms and peak RSS 195 MiB.
- **PERF03 · Deduplication.** Numbers, bigints, and strings carry type tags, and string keys include their length. The existing Map holds these keys. Partially null keys, Dates, and Buffers retain their original encoding. Page order restoration uses the same keys. This change took composite-key hydration from 2.628 to 1.160 ms and retained heap growth from 0.671 to 0.634 MiB without adding a tree of per-component Maps.
- **PERF04 · Plan reuse.** We compared reusing a plan for a fixed tenant and selection with compiling, generating SQL, and hydrating on each call. For four parents the adopted version took 0.00123 vs. 0.00604 ms, saving about 4.8 µs per call. For 20 columns the figures were 2.289 vs. 2.442 ms. Changing tenants produced different SQL for identical selections across requests. Scopes, relation predicates, and column callbacks can depend on context. The measured savings did not justify caching their results across requests.
- **PERF06 · Variation.** Across three trials, medians for 20 standard columns ranged from 3.95–4.08 ms at baseline and 2.26–2.41 ms after adoption. Deep relations ranged from 8.57–8.96 and 3.00–3.18 ms. For heap measurements we retained inputs, forced GC before and after hydration, and measured the increase for results and hydration state. GC variation exceeded the difference for small row counts. Separate diagnostics across eight runs (20 standard columns, all custom, deep relations, composite keys) observed no completed optimizations or deoptimizations during the 21 samples. Synchronous GC counts changed from 7 to 3, 8 to 3, 10 to 3, and 3 to 1 respectively. Timings in the table were collected with tracing disabled.

## PERF05 · Multiple to-many relations and aggregate pagination

We fetched two independent relations for 48 parents, paging 16 parents at a time by descending maximum child ID. Both strategies reused the aggregate from parent selection during hydration. We checked parent order, aggregate values, every child ID and its order, the next page, and cursors. When another connection committed a child update immediately after parent selection, both strategies returned the pre-update value within the same REPEATABLE READ transaction.

| DB | Children per parent | Strategy | SELECTs | Rows fetched | JSON bytes | Baseline p50 ms | Adopted p50 / p95 ms |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| MySQL | 1 × 1 | batch | 3 | 49 | 992 | 1.14 | 1.19 / 1.61 |
| MySQL | 1 × 1 | joined | 2 | 33 | 831 | 0.86 | 0.92 / 1.91 |
| MySQL | 12 × 16 | batch | 3 | 465 | 11,441 | 2.58 | 3.38 / 4.51 |
| MySQL | 12 × 16 | joined | 2 | 3089 | 123,120 | 9.26 | 8.65 / 10.21 |
| PostgreSQL | 1 × 1 | batch | 3 | 49 | 958 | 1.35 | 1.24 / 1.81 |
| PostgreSQL | 1 × 1 | joined | 2 | 33 | 797 | 1.00 | 0.98 / 1.11 |
| PostgreSQL | 12 × 16 | batch | 3 | 465 | 11,407 | 2.79 | 2.10 / 3.04 |
| PostgreSQL | 12 × 16 | joined | 2 | 3089 | 123,086 | 10.26 | 6.69 / 8.39 |

After five warm-up runs we alternated strategies for 21 measurements. Timings include database round trips, driver decoding, and Entity hydration. A separate call recorded statements, rows, and bytes. Byte counts measure the JSON size of decoded rows and exclude protocol headers. Within each database and strategy, SQL, results, and row counts matched across versions.

Each version and database ran in one process for a short measurement. For the MySQL 12 × 16 batch case, median latency rose from 2.58 to 3.38 ms despite faster isolated hydration.

For one child on each branch, joins had the lower median on both databases. At 12 × 16, batching each branch reduced rows from 3,089 to 465 and lowered both median and p95 on both databases. Fan-out depends on the data, so there is no new automatic threshold. Use `relationStrategy: "joined"` for relations with known small cardinality. [Configuration and batching criteria](entity-builder.md#connections-pagination-and-result-size)

## Paging by highest amount with an aggregate filter

With `aggregatePageStrategy.childIndex`, `fetchCursorPage` reads up to 512 detail rows from the `(amount, order_id)` index in descending amount order, then applies the original filters and scope to candidate orders. Ties use descending order primary key. For `limit: 20`, candidates are used once the first 21 orders, including lookahead, have a definite rank. If ties at row 512 leave the ranking uncertain or there are too few candidates, the same SQL falls back to standard aggregation. A cursor with a NULL maximum or a limit of at least 512 uses standard aggregation from the start. [API and eligibility](../packages/entity/README.md#accelerate-highest-amount-pages-with-a-child-index)

On December 8, 2026, we measured `29764b6` with 16,000 orders for one tenant, concurrency 16, and 20 orders per page. When 80% of orders passed the paid-count filter, first-page p95 fell from 286.4 to 20.4 ms on MySQL and from 128.9 to 11.6 ms on PostgreSQL. At 10% selectivity there were too few candidates and both strategies exceeded 100 ms. Each figure is the median p95 of three runs.

Consider both orders per tenant and the number of **distinct qualifying orders** near the top of the amount index. Many expensive lines from the same order contribute only one candidate even at high overall selectivity. Set `explain: true` in the benchmark to record plans for pages one and two. Compare p95 with `standard` for lists that often fall back. [Measurement profiles and results for both pages](../test/README.md#measured-childindex-performance-with-an-aggregate-filter)

## Deep pages and skewed detail counts

On December 8, 2026, we tested MySQL and PostgreSQL with two tenants of 2,200 orders each. For each tenant, 89 orders had 600 visible lines and the rest had six. Every order also had one hidden high-value line, and several orders tied on amount. We required three visible paid lines and fetched 20 orders at a time by descending maximum amount, then descending order ID. Values are milliseconds, reported as the median p95 across three runs of 48 requests at concurrency four per strategy. [Reproduce the benchmark](../test/README.md#compare-deep-pages-count-predicates-and-batch-id-lookups)

| Page | Confirmed candidates (21 needed) | MySQL standard / childIndex | PostgreSQL standard / childIndex |
| ---: | ---: | ---: | ---: |
| 1 | 0 | 130.86 / 124.35 | 6.46 / 8.40 |
| 10 | 21 | 118.95 / 4.91 | 5.90 / 1.96 |
| 50 | 1 | 125.39 / 137.55 | 6.52 / 9.14 |

On both databases the child index supplied enough candidates for pages 2–49. Pages 1 and 50 fell back within the same SQL statement. Rows, order, maximum amounts, and next cursors matched across strategies on all 50 pages. MySQL may return integer MAX as a number or bigint depending on the query. Safe integers produce identical cursors in both cases, and larger bigints retain their precision.

### Paid-count thresholds

Using `(order_id, paid, hidden)` to look up paid lines per order, we compared counting all matches with testing for the third match. For display and sorting, the former reuses the count. The latter checks existence first and computes the exact count separately.

| Visible lines per order | Use | MySQL count / existence | PostgreSQL count / existence |
| ---: | --- | ---: | ---: |
| 6 | Filter | 12.82 / 10.89 | 3.90 / 3.83 |
| 600 | Filter | 10.64 / 8.61 | 2.32 / 0.69 |
| 6 | Display and sort | 15.47 / 15.98 | 5.78 / 7.93 |
| 600 | Display and sort | 12.28 / 10.84 | 2.42 / 2.39 |

For 600 lines on PostgreSQL, the plan read an average of three child index rows per order, down from 439. MySQL also applied LIMIT/OFFSET to the correlated subquery. We checked IDs and counts on both databases against the fixture data. Entity uses existence checks for standalone positive `COUNT(*) >= N` filters. Queries needing the exact value share the aggregate.

### Batch lookups with findByIds

Before adopting ordinals for integer primary keys, we compared the then-current `findByIds`, an integer `IN` lookup reordered in JS, and a LEFT JOIN assigning each JSON input an ordinal in the database. The ordinal SQL was specific to this table and excluded generic Entity hydration costs.

| Inputs | MySQL original / IN / ordinal | PostgreSQL original / IN / ordinal |
| ---: | ---: | ---: |
| 10 | 1.22 / 1.00 / 0.57 | 1.95 / 1.49 / 1.07 |
| 100 | 4.61 / 1.73 / 0.54 | 6.47 / 1.78 / 0.53 |
| 500 | 30.25 / 6.40 / 2.87 | 70.75 / 4.57 / 2.46 |

At 500 inputs, the original SQL was 93,902 bytes on MySQL and 94,401 on PostgreSQL. Integer IN used 2,799 bytes on both. We checked every input position, including duplicates, missing and out-of-tenant IDs, and `"02"` and `"2"` for the same integer. With PostgreSQL `CHAR(6)` or a MySQL PAD SPACE collation, string keys `"ab"` and `"ab "` match the same row. A JS Map keyed directly by these strings misses one match. Database-side ordinals matched both, so we adopted them for Entity.

#### Ordinals including Entity hydration

We ran the same benchmark and inputs against Entity before (`e3e6b98`) and after the change. Values are median p95 in milliseconds across three runs of 48 samples at concurrency four. Manually defined entities compare string primary keys directly in the database. Table-derived entities receive integer primary keys. Both measurements include Entity scope, SQL generation, and hydration.

| Inputs | MySQL manual (before → after) | MySQL integer definition | PostgreSQL manual | PostgreSQL integer definition |
| ---: | ---: | ---: | ---: | ---: |
| 10 | 6.57 → 2.05 | 2.63 → 1.05 | 2.11 → 1.34 | 1.93 → 0.89 |
| 100 | 10.19 → 6.10 | 5.39 → 4.10 | 11.04 → 2.00 | 11.13 → 1.77 |
| 500 | 58.86 → 16.15 | 49.48 → 10.94 | 106.16 → 8.53 | 155.51 → 6.78 |

Integer and UUID primary keys, including composite keys, can join against rows with ordinals. PostgreSQL uses the source column type to type string inputs. For unknown types such as manual MySQL definitions, each literal is compared with the original column to map ordinals to primary keys, sharing relation loading and hydration. Cases requiring separate evaluation, such as locks or window functions, use individual queries per ID. [API details](../packages/entity/README.md#look-up-multiple-primary-keys)
