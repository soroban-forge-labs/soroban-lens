# Integrity checksums and the daily rollup

## Per-batch checksums (`lens verify`)

Every `insertEvents` / `insertDecoded` call that writes at least one new row also
writes one row to `insert_batches`, in the same transaction. That row holds the ids
of the events the batch actually inserted (replayed duplicates are left out) and a
SHA-256 over their raw XDR:

```
for each inserted event, in event id order:
  id "\n" JSON(topicsXdr) "\n" valueXdr "\n"
```

Only the raw XDR is covered, because it is the source of truth. Every decoded
column can be rebuilt from it (`lens verify --repair`), but nothing can rebuild a
changed XDR.

`lens verify` reads each batch's rows back, recomputes the hash and reports
`insert batch <n>: checksum mismatch ...` for any batch whose raw XDR changed on disk
or by hand. `--repair` cannot fix a mismatch, since there is nothing to rebuild it
from. Restore from a backup, or re-index that ledger range.

A batch that has lost rows to `lens prune`, retention or `deleteEvents` is
skipped. Removing rows on purpose is not corruption, and the checksum only works
over the whole batch.

### Cost

- **Writes:** one SHA-256 pass over the XDR the batch already has in memory, plus
  one extra `INSERT` per batch (not per event). In practice this is lost in the noise
  next to the per-event inserts and index updates.
- **Disk:** per batch, a 64-character hash, a timestamp and the event ids as JSON,
  about 25 bytes per event. With the default batch sizes that is well under 1% of
  a typical event row, which carries several hundred bytes of XDR and decoded JSON.
- **`lens verify`:** reads every stored event's raw XDR once more and hashes it.
  That is linear in database size and about as expensive as a full table scan, so
  run it from cron or after an incident, not on every start.

## Daily rollup (`event_daily_counts`)

`event_daily_counts` holds `(contract_id, topic, day) -> count, first_ledger,
last_ledger`, where `topic` is the first topic (`''` when there is none) and `day`
is `closed_at_unix / 86400` (UTC). Database triggers keep it exact on every write
path: insert, prune, delete, repair and import.

It answers:

- `countByTopic` (the top topics in `/stats`).
- `countByTimeBucket(query, 'day')` whenever the query filters only on
  `contractId` / `contractIds` and/or an untyped first topic. Any other filter, or
  a minute or hour bucket, still counts raw rows.

`lens rollup rebuild` recomputes the table from `events` in one transaction. A
rebuild and the incremental triggers give identical rows, and the conformance
suite checks that on every backend.
