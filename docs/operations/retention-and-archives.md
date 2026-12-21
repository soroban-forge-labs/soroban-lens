# Retention, archives and hidden contracts

## Archiving instead of deleting (#390)

`lens prune` deletes rows for good. Add `--archive <dir>` to keep them cheaply
instead:

```sh
lens prune --older-than-days 90 --archive /backups/lens-archive
```

Rows matching the prune bounds are written to compressed NDJSON, one file per
contract and month (UTC, by ledger close time), and only then deleted:

```
/backups/lens-archive/
  CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC/
    2026-08.ndjson.gz
    2026-09.ndjson.gz
```

Each line is one event as the store returns it: raw XDR, decoded JSON and
metadata. Later runs for the same contract and month append a new gzip member to
the same file, and `zcat`, `gzip -dc` and the importer all read the file as one
stream. Hidden contracts are archived like any other.

The rows of each batch are fsynced to the archive before they are deleted. A
crash in between leaves rows that are both archived and still in the database.
The next run archives them again, and import ignores the duplicates.

### Bringing archived rows back

```sh
lens archive import /backups/lens-archive                 # everything
lens archive import /backups/lens-archive/C.../2026-08.ndjson.gz  # one month
```

Import is idempotent on the event id, so importing a file twice, or after a
partial import, is safe. Derived data (addresses, typed fields, the daily rollup,
contract summaries) is rebuilt on insert, exactly as for freshly indexed rows.
The round-trip test archives, deletes, imports and then compares the row count
and a raw-XDR checksum with the original.

To query an archive without importing it, read it with DuckDB directly:

```sql
SELECT count(*) FROM read_json_auto('/backups/lens-archive/*/*.ndjson.gz');
```

## Hiding a contract (#389)

Hide a contract to take it out of view without losing its data:

```sh
lens contract hide CDLZ...      # left out of /contracts and default queries
lens contract hidden            # list hidden contracts
lens contract unhide CDLZ...    # undo
```

A hidden contract is left out of contract lists and out of every event query
that does not name it, including totals and day buckets. A query that names it
(`contractId=` / `contractIds=`) still returns its rows, and `includeHidden: true`
in the store query includes it everywhere. These still include hidden contracts:
`lens export`, `lens store copy`, `lens verify` and archiving. The store methods
are `hideContract`, `unhideContract` and `listHiddenContracts`, on both backends.
