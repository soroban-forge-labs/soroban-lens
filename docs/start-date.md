# Starting from a date

Both `lens index` and `soroban-lens-ingest` accept `--start-date` (or
`LENS_START_DATE`) in place of `--start-ledger`:

```bash
lens index -c <contract> --start-date 2026-12-15
soroban-lens-ingest -c <contract> --start-date 2026-12-15T09:30:00Z
```

- A date alone means midnight UTC. A date-time needs a zone (`Z` or
  `+01:00`), since without one it would mean a different instant on every
  machine.
- The start is the first ledger that closed at or after that moment. Lens
  finds it by binary search over `getLedgers` close times: about 17 calls for
  a week of ledgers. Each `getLedgers` answer carries the ledger's full
  metadata (tens of KB), so this is done once, at startup.
- Like `--start-ledger`, it only places streams that have no saved cursor.
  A stream that already has one resumes from it.
- A date before the RPC node's retention window is an error that names the
  oldest ledger the node has and when it closed. Use a later date or a node
  that keeps more history. `lens index` can also backfill older ledgers from
  a history archive with `--archive-url` and `--start-ledger`.
- A date after the latest ledger but not in the future starts at the next
  ledger. A date in the future is an error.
- Use either `--start-date` or `--start-ledger` (`LENS_START_LEDGER`), not both.
