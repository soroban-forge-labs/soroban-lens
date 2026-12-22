---
"@soroban-lens/ingest": minor
"@soroban-lens/store": minor
"@soroban-lens/cli": minor
---

`LENS_TX_SOURCES=true` records the source account of each indexed transaction (one `getTransaction` per new transaction, batched and cached; off by default) in a new `transaction_sources` table, schema v13 (#358). `--start-date` / `LENS_START_DATE` starts indexing at the first ledger closed at or after an ISO 8601 date, found by binary search over `getLedgers` (#362). A page whose store fails is fetched again from its starting cursor with backoff instead of ending the run (`processPage` / `pageRetry` on `EventPoller`, `LENS_PAGE_RETRIES`), counted in `lens_page_retries_total` (#364).
