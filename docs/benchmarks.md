# Benchmarks

`npm run bench` measures insert throughput, query latency by filter and API
response times against a generated dataset of 1,000,000 events, so a claim like
"a benchmark shows..." has somewhere to be checked.

## Running

```bash
npm run bench                  # 1M events; writes bench/results/latest.json
npm run bench:quick            # 50k events, a smoke run
npm run bench -- --seed 7      # a different (still deterministic) dataset
npm run bench -- --out bench/results/before.json
```

A full run takes a few minutes, almost all of it seeding. It needs Node 22.13+
and no network. `bench/results/` is git-ignored.

| Flag | Default | Meaning |
|---|---|---|
| `--events` | `1000000` (or `LENS_BENCH_EVENTS`) | Dataset size. Runs of different sizes are not comparable. |
| `--seed` | `1` | PRNG seed. The same seed builds the same database. |
| `--out` | `bench/results/latest.json` | Where to write the results. |
| `--root` | `.` | Benchmark another checkout's built packages (used by CI for the base commit). |
| `--skip-api` | off | Skip the HTTP section. |

## What is measured

The dataset is deterministic and realistic rather than uniform: 1000 contracts
and 5000 accounts with long-tail popularity, mostly SAC-style `transfer`
events with `i128` amounts, plus mint, burn, approve and swap, and a rare topic
for search.

- **`insert.*`**: events per second through `insertEvents` (XDR decode, row
  insert, address index), overall and for the median 5000-event batch.
- **`query.*`**: `EventStore.queryEvents` and the aggregate methods, 50-row
  pages. Cases ending `_exact_count` pay for a real `COUNT(*)` (the count cache
  is off); the others use `skipTotal`. Covers hot and cold contracts, topic
  prefix, hot and cold address, ledger and time windows, tx hash, a deep
  cursor page, single-event lookup, FTS search (skipped when SQLite has no
  FTS5), `countByTopic` and `countByTimeBucket`. Contract listing compares a
  fresh `GROUP BY events` scan (`query.list_contracts_group_by`) with the
  summary-table lookup used by `listContracts` (`query.list_contracts`). The
  latter keeps the pre-change metric name so CI compares the optimization with
  the old implementation.
- **`api.*`**: the built API (`packages/api/dist/bin.js`) as a child process:
  `/health`, `/contracts`, `/contracts/<id>/events?limit=50` for a hot and a
  cold contract, and eight concurrent clients against the hot one (requests per
  second and latency).

Latencies are medians (p50); p95 is recorded alongside. Every case checks that
it actually returned rows, so a broken filter fails the run instead of
reporting a fast, meaningless number.

The contract-list comparison uses the same deterministic fixture and page
size for both paths. Run the default 1,000,000-event fixture for a representative
measurement; `npm run bench:quick` is only a smoke test.

## Typed field queries at scale (#193)

`bench/typed-field-query.bench.js` is separate from the main suite above: it
measures `EventQuery.typedField`/`typedValue`/`typedGte`/`typedLt` lookups
specifically, with the typed-field index on and off, over a dedicated
synthetic SAC-transfer dataset (bypassing XDR decode via `insertDecoded`, so
seeding time isn't dominated by the decoder).

```bash
node packages/store/bench/typed-field-query.bench.js                    # 200k rows, a smoke run
node packages/store/bench/typed-field-query.bench.js --rows 10000000    # the target: 10,000,000 rows
```

Needs `packages/store` built first (`npm run build`). A 10M-row run seeds for
several minutes before reporting equality and range query latency, indexed vs.
unindexed, and the resulting speedup factor.

## Comparing

```bash
npm run bench -- --out bench/results/before.json
# ...make a change, rebuild...
npm run bench -- --out bench/results/after.json
npm run bench:compare -- bench/results/before.json bench/results/after.json
```

`bench:compare` prints a table and exits 1 if any metric is more than 25%
worse (`--threshold`), ignoring latency changes smaller than 0.5 ms
(`--min-ms`). Runs from different dataset sizes or seeds are refused.

Compare runs from the same machine. Absolute numbers depend on hardware, which
is why there is no committed baseline file.

### Contract summaries (#152)

On the 1,000,000-event fixture (seed 1), listing 100 contracts took 12,190.555
ms p50 / 13,035.985 ms p95 with a fresh `GROUP BY events` scan, compared with
0.468 ms p50 / 0.722 ms p95 through `listContracts` and the summary table
(seven samples per path). This run used Node v24.15.0 on Windows x64 with an
Intel Core i7-7600U; absolute timings are machine-specific.

## In CI

`.github/workflows/bench.yml`:

- **Pull requests** build and benchmark the PR, then check out the base commit,
  build it and benchmark it on the same runner with the same harness, and
  compare. A significant regression fails the check, annotates the PR and
  writes the table to the job summary.
- **Pushes to `main`** benchmark and upload `bench/results/head.json` as an
  artifact (90 days), which is the history of the numbers over time.

Shared runners are noisy, so the threshold is deliberately generous. If a PR is
flagged and you suspect noise, re-run the job; a real regression reproduces.

## Adding a benchmark

Add a case to the `cases` list in `bench/run.js` (store) or a call in the API
section. Give it a stable name, because `compare.js` matches metrics by name. A
metric present on only one side is reported as new or removed, never as a
regression.

## Typed-field insert cost (#156)

```bash
npm run bench:typed-fields -w @soroban-lens/store
```

The store benchmark cycles through 1,000 SAC fixture-backed events per trial
with unique ids, runs three trials for each mode, and saves the contract spec
before timing. On this Windows checkout (2026-11-25), the median was 1,940 ms
with indexing disabled and 3,116 ms with it enabled (+60.6%). The extra cost is
why typed-field indexing is opt-in.

## Adaptive page size (#14)

```bash
npm run bench:page-size
```

Drives the real `EventPoller` against a simulated node: the same history served
twice, once at the fixed default page size and once with
`LENS_PAGE_SIZE_MIN=100` / `LENS_PAGE_SIZE_MAX=10000`. The node's response time
grows with page size, and in the second scenario it fails any request that would
take more than five seconds. Simulated rather than live, because the comparison
needs identical conditions twice; the latency constants are illustrative.

Recorded 2026-11-21:

| scenario | mode | events | round trips | failed requests | simulated time |
|---|---|---:|---:|---:|---:|
| busy contract, healthy node | fixed 200 | 100000 | 501 | 0 | 97.2s |
| busy contract, healthy node | adaptive 100..10000 | 100000 | 15 | 0 | 24.3s |
| busy contract, node times out above ~4000/page | fixed 200 | 100000 | 501 | 0 | 197.2s |
| busy contract, node times out above ~4000/page | adaptive 100..10000 | 100000 | 35 | 0 | 127.3s |
| quiet contract | fixed 200 | 150 | 1 | 0 | 2.2s |
| quiet contract | adaptive 100..10000 | 150 | 1 | 0 | 2.2s |

The page size grows while pages come back full and fast, halves on a slow page
or a failed request, and after a shrink will not grow back past the size that
was too much until 50 good pages in a row. In the timeout scenario, slow pages
shrink it before any request actually fails, which is why the error count stays
at zero.

## Query plans (#385)

`bench/query-plans.js` loads the synthetic dataset (skewed: a few contracts hold
most events, ids are TOIDs so id order is ledger order), runs ANALYZE, runs each
scenario through the real store, and explains every SELECT the store issued:
`EXPLAIN QUERY PLAN` on SQLite, `EXPLAIN (ANALYZE)` on Postgres.

```sh
npm run build -w @soroban-lens/store
node bench/query-plans.js --events 100000 --postgres-url postgres://localhost/lens
```

The run below used 100,000 events over 1,000 contracts, SQLite 3.53 (Node 26)
and Postgres 16. The hot contract holds about 10% of the events and the cold one 18.

### The main list query

`GET /contracts/{id}/events`: `contract_id = ? ORDER BY id DESC LIMIT n`,
with `id < cursor` on later pages.

| | SQLite | Postgres |
|---|---|---|
| First page | `idx_events_contract_id_desc (contract_id=?)` | backward scan of `events_pkey`, filtering by contract (453 rows read for 51) |
| Next page by cursor | `idx_events_contract_id_desc (contract_id=? AND id<?)` | backward scan of `events_pkey` from the cursor (550 rows read for 51) |
| Oldest first by cursor | same index, forward | forward scan of `events_pkey` from the cursor |
| A cold contract | `idx_events_contract_id_desc` | `idx_events_contract_id_desc` |
| Total (`COUNT(*)`) | covering scan of `idx_events_contract_id_desc` | index-only scan of `idx_events_contract_id_desc` |
| "Is there a newer page" probe | covering index seek | index-only scan |

No full table scan on either backend. On Postgres, for a contract holding a tenth
of the table the planner prefers walking the primary key and skipping other
contracts' rows: about 10 rows per result row, already in order. That is
cheaper than it looks, and it switches to `idx_events_contract_id_desc` as soon
as the contract is a small share of the table (the cold contract). The plan
test below proves an index is always available; it does not pin which one.

The `COUNT(*)` that gives `total` was a sequential scan on Postgres right after
loading, before VACUUM had set the visibility map. Autovacuum does that within
minutes of a bulk load; the script runs `VACUUM ANALYZE` as autovacuum would.
`skipTotal=true` avoids the count entirely, and the count is cached for two
seconds either way.

### Other filters

| Query | SQLite | Postgres |
|---|---|---|
| Contract and ledger range | `idx_events_contract_ledger (contract_id=? AND ledger>? AND ledger<?)`, then sort | `idx_events_ledger` for a narrow range (1,020 rows read for 51 ledgers); the probe uses `idx_events_contract_ledger` |
| Contract and first topic | `idx_events_contract_topic0` | backward `events_pkey` (hot contract); `idx_events_contract_topic0` for the probe |
| All contracts, newest first | backward scan of the primary key, `LIMIT` stops it after one page | same |
| Ledger range only | `idx_events_ledger`, then a sort of that range | same |
| Transaction hash | `idx_events_tx_hash` | same |

The hidden-contracts filter (`contract_id NOT IN (SELECT ... hidden_contracts)`)
is a lookup in that table's primary key on SQLite and a hashed subplan on
Postgres. The `Seq Scan on hidden_contracts` in Postgres plans is over that
tiny table, not over events.

### What changed

Before this, "contract and ledger range" on SQLite walked every event in the
ledger range through `idx_events_ledger` and dropped other contracts' rows. On a
busy network that is every contract's traffic for the range. Migration 18 adds
`idx_events_contract_ledger (contract_id, ledger, id)` on both backends, which
narrows to the contract first. It also serves the existence probe as a covering
index. No index was removed: each existing one is chosen by at least one
scenario above.

### Keeping it that way

- `packages/store/test/query-plans.test.js` checks the SQLite plans of the
  store's real statements (no full scans, expected indexes).
- `packages/store/test/postgres-query-plans.test.js` runs with
  `LENS_TEST_POSTGRES_URL` set. With `enable_seqscan = off` it fails if the
  main list query, its cursor pages, its count or the contract-and-ledger query
  plan a `Seq Scan on events`, which only happens when no index fits.

## k6 API load test (#464)

`bench/k6/api-load.js` is a [k6](https://k6.io/) script for the API's main read
routes. `bench/load.js` seeds a fresh synthetic database with the same
deterministic generator as the rest of this suite (`bench/lib/dataset.js`),
starts the API against it, runs k6, and writes `bench/results/load-latest.json`
and `bench/results/load-latest.md`.

```bash
npm run build -w @soroban-lens/store -w @soroban-lens/api

# SQLite
npm run bench:load -- --backend sqlite

# Postgres (needs the optional pg package: npm install --no-save pg@8)
npm run bench:load -- --backend postgres \
  --postgres-url postgres://lens:lens@localhost:5432/lens

# Both, one after the other, in one report
npm run bench:load -- --backend both \
  --postgres-url postgres://lens:lens@localhost:5432/lens \
  --events 20000 --rate 1 --duration 15s --p95-ms 3000
```

k6 must be on `PATH`, or passed with `--k6 <path>` / `K6=<path>`. The SQLite run
starts the real `packages/api/dist/bin.js`. The Postgres run goes through
`bench/lib/postgres-api.js`, which calls the same `createApiServer()` with the
same server defaults, over a `PostgresEventStore` in a throwaway schema that is
dropped afterwards; the API binary itself only wires SQLite.

| Flag | Default | Meaning |
|---|---|---|
| `--backend` | `sqlite` | `sqlite`, `postgres` or `both`. |
| `--postgres-url` | `$LENS_BENCH_POSTGRES_URL` / `$LENS_TEST_POSTGRES_URL` | Postgres connection string. |
| `--events` | `20000` | Synthetic events to seed. |
| `--seed` | `1` | Deterministic dataset seed. |
| `--rate` | `20` | Requests per second **per route** (constant arrival rate). |
| `--duration` | `15s` | Load duration. |
| `--routes` | the six data routes below | Comma-separated subset. |
| `--p95-ms` | `500` | Per-route p95 latency threshold. |
| `--max-failure-rate` | `0.01` | Per-route failed-request threshold. |
| `--k6` | `$K6` / `k6` | k6 executable. |
| `--out` / `--md` | `bench/results/load-latest.{json,md}` | Report paths. |

The default routes are `contracts`, `contract_events_hot`,
`contract_events_cold`, `events_latest`, `event_by_id` and `contract_topics`.
`health` and `stats` are available through `--routes` but are not in the default
set: they are probe/diagnostic endpoints, and on Postgres their aggregate scans
dominate a short test.

Each route is its own constant-arrival-rate scenario. The script records
per-route request count, failure rate and latency (p50/p95/p99), fails the run
when a route misses its threshold, and fails when fewer than one request was
made for a route, so a broken URL cannot look fast.

### Recorded run

Windows 11 x64, Intel Core i5-8365U (8 logical CPUs), Node v24.18.0, k6 v0.55.0,
20,000 synthetic events, seed 1, 1 request/s per route for 15s, 0% failures and
0 dropped iterations on both backends:

```bash
LENS_READ_POOL_SIZE=0 node bench/load.js --backend both \
  --postgres-url postgres://lens:lens@127.0.0.1:5432/lens \
  --events 20000 --rate 1 --duration 15s --p95-ms 3000
```

#### SQLite

| Route | Requests/s | p50 (ms) | p95 (ms) | p99 (ms) | Failed |
|---|---:|---:|---:|---:|---:|
| `contracts` | 1.0 | 508.86 | 991.17 | 1045.01 | 0.00% |
| `contract_events_hot` | 1.1 | 351.47 | 614.93 | 686.82 | 0.00% |
| `contract_events_cold` | 1.0 | 371.05 | 730.05 | 831.65 | 0.00% |
| `events_latest` | 1.1 | 147.70 | 247.15 | 338.36 | 0.00% |
| `event_by_id` | 1.1 | 316.90 | 660.27 | 806.59 | 0.00% |
| `contract_topics` | 1.1 | 349.24 | 590.48 | 591.93 | 0.00% |
| **All routes** | 6.1 | 342.91 | 698.05 | 969.06 | 0.00% |

Requests: 94; dropped iterations: 0.

#### Postgres

| Route | Requests/s | p50 (ms) | p95 (ms) | p99 (ms) | Failed |
|---|---:|---:|---:|---:|---:|
| `contracts` | 0.9 | 894.22 | 1033.07 | 1058.82 | 0.00% |
| `contract_events_hot` | 1.0 | 891.67 | 1183.67 | 1505.71 | 0.00% |
| `contract_events_cold` | 0.9 | 875.77 | 984.75 | 1020.21 | 0.00% |
| `events_latest` | 0.9 | 898.29 | 1045.51 | 1195.75 | 0.00% |
| `event_by_id` | 1.0 | 877.51 | 1119.58 | 1476.95 | 0.00% |
| `contract_topics` | 0.9 | 887.79 | 985.35 | 1036.66 | 0.00% |
| **All routes** | 5.5 | 886.79 | 1049.49 | 1568.09 | 0.00% |

Requests: 92; dropped iterations: 0.

These are low-rate latency numbers, not saturation points, and they are specific
to this machine:

- SQLite was run with `LENS_READ_POOL_SIZE=0` (reads on the request thread).
  The default two-worker read pool could not start on this checkout: the
  checked-out `packages/store` had unrelated breakages (duplicate migration
  versions 13–15, and a decode-worker message shape that does not match what
  `PooledSqliteEventStore` waits for). The run used temporary local patches in
  the git-ignored `packages/store/dist` only; no store source was changed for
  this benchmark. On a healthy checkout the default pool should lower SQLite
  latency.
- Postgres latency is dominated by the per-request schema check: every data
  route calls `store.getStats()` to confirm the schema version, and Postgres
  `getStats()` includes `pg_database_size()`, which took about 0.4–0.5 s on this
  Windows machine. The event queries themselves took a few milliseconds in
  isolation. On Linux the same requests should be much faster.
- The `--p95-ms 3000` threshold was chosen to fit this machine; the script
  default is 500 ms. Raise `--rate` to find where either backend saturates.
