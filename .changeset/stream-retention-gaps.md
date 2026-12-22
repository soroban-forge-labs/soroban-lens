---
"@soroban-lens/ingest": minor
"@soroban-lens/store": minor
"@soroban-lens/cli": minor
---

A stream whose saved cursor fell out of RPC retention now logs the missing ledger range, records it as a gap, and carries on from the oldest ledger the node still has; only that stream restarts. With `LENS_ARCHIVE_URL` set, the gap is backfilled from the archive first. `lens doctor` lists recorded gaps with their ledger ranges. Adds the `ingest_gaps` table (schema v13).
