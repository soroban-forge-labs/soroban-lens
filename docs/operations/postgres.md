# Running Lens on Postgres

Lens ships with a SQLite backend by default. The Postgres backend is selected
through the `EventStore` seam (see [`docs/architecture.md`](../architecture.md)),
so the API and web UI are unchanged — only the store implementation and its
connection settings differ.

This guide covers running Lens against Postgres: bringing it up with the
bundled compose file, tuning it, backing it up, and migrating an existing
SQLite database.

## Setup with `docker-compose.postgres.yml`

The repository ships a compose file that starts Postgres alongside the indexer
and API, wired to the Postgres backend.

```sh
# Start Postgres + Lens (indexer and API) in the background
docker compose -f docker-compose.postgres.yml up -d

# Follow logs
docker compose -f docker-compose.postgres.yml logs -f

# Check the API is serving
docker compose -f docker-compose.postgres.yml exec api lens doctor

# Stop everything, keeping the Postgres volume
docker compose -f docker-compose.postgres.yml down

# Stop and delete the Postgres volume (destroys all indexed data)
docker compose -f docker-compose.postgres.yml down -v
```

The compose file sets `LENS_DATABASE_URL` for the indexer and API. To point at
your own Postgres instead, override it:

```sh
export LENS_DATABASE_URL="postgres://lens:lens@db.example.com:5432/lens?sslmode=require"
```

## Recommended settings

### Sizing

Storage is dominated by the raw XDR kept on every row (see the data model in
[`docs/architecture.md`](../architecture.md)). As a rough starting point:

| Workload | vCPU | RAM | Disk |
|---|---|---|---|
| Single contract, light traffic | 2 | 4 GB | 20 GB |
| Up to ~25 contracts (concurrent chunks) | 4 | 8 GB | 100 GB |
| Heavy multi-contract indexing | 8 | 16 GB | 500 GB+ |

Give Postgres `shared_buffers` about 25% of RAM and leave headroom for the
indexer's decode buffers. Disk should be SSD; the keyset pagination and topic
filters are index-bound.

### Indexes

The schema creates the indexes the query paths need:

- the primary key on `events.id` (fixed-width, sorts in ledger order — this is
  what keyset pagination uses),
- indexes on the scalar topic projections `topic0`…`topic3` for prefix
  filtering,
- the `stream_state` primary key for per-chunk cursors.

Do not drop these. If you add ad-hoc indexes for your own queries, create them
`CONCURRENTLY` so the indexer is not blocked:

```sql
CREATE INDEX CONCURRENTLY idx_events_ledger ON events (ledger);
```

### Vacuum and autovacuum

The indexer writes continuously and the API reads, so dead tuples accumulate.
Keep autovacuum on and make it more aggressive than the defaults for the
`events` table:

```sql
ALTER TABLE events SET (
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_analyze_scale_factor = 0.02
);
```

Check bloat and last vacuum with:

```sql
SELECT relname, n_live_tup, n_dead_tup, last_autovacuum
FROM pg_stat_user_tables
WHERE relname IN ('events', 'stream_state');
```

### Connection limits

Each indexer worker and each API request holds a connection. Size
`max_connections` for the sum of both, plus headroom for admin sessions, and
cap the application pools rather than raising `max_connections` without bound.

```sql
SHOW max_connections;
SELECT count(*) FROM pg_stat_activity WHERE datname = 'lens';
```

If you run several Lens instances against one database, put PgBouncer in front
in transaction pooling mode and keep the per-instance pool small.

## Sharding streams across indexer processes

By default a single indexer process handles every stream, so decoding is
CPU-bound on one core. With hundreds of contracts, split the work across `M`
indexer processes with `--shard N/M`: each process takes the streams whose
stable hash modulo `M` equals `N` (`0 <= N < M`). Every stream is assigned to
exactly one shard, so the processes never overlap and no stream is skipped.

```sh
# Four indexer processes sharing one Postgres database
lens index --shard 0/4 &
lens index --shard 1/4 &
lens index --shard 2/4 &
lens index --shard 3/4 &
```

The shard assignment is derived from a stable hash of the stream id, so it does
not change between restarts or across machines. Keep `M` the same for all
processes; if you change `M`, restart all of them together so the assignment is
consistent.

### Compose example

Add one indexer service per shard to your compose file, each with a distinct
`--shard` value and the same `LENS_DATABASE_URL`:

```yaml
services:
  db:
    image: postgres:16
    environment:
      POSTGRES_USER: lens
      POSTGRES_PASSWORD: lens
      POSTGRES_DB: lens
    volumes:
      - pgdata:/var/lib/postgresql/data

  indexer-0:
    image: lens:latest
    command: ["lens", "index", "--shard", "0/4"]
    environment:
      LENS_DATABASE_URL: postgres://lens:lens@db:5432/lens
    depends_on: [db]

  indexer-1:
    image: lens:latest
    command: ["lens", "index", "--shard", "1/4"]
    environment:
      LENS_DATABASE_URL: postgres://lens:lens@db:5432/lens
    depends_on: [db]

  indexer-2:
    image: lens:latest
    command: ["lens", "index", "--shard", "2/4"]
    environment:
      LENS_DATABASE_URL: postgres://lens:lens@db:5432/lens
    depends_on: [db]

  indexer-3:
    image: lens:latest
    command: ["lens", "index", "--shard", "3/4"]
    environment:
      LENS_DATABASE_URL: postgres://lens:lens@db:5432/lens
    depends_on: [db]

  api:
    image: lens:latest
    command: ["lens", "serve"]
    environment:
      LENS_DATABASE_URL: postgres://lens:lens@db:5432/lens
    ports:
      - "8080:8080"
    depends_on: [db]

volumes:
  pgdata:
```

Scale the number of indexer services with the number of contracts you index;
each shard is an independent process, so you can also run shards on separate
hosts as long as they share the same Postgres database.

## High availability with advisory locks

To run a standby indexer that takes over automatically, start a second indexer
with the same `--shard` value. On Postgres, each shard takes a session-level
advisory lock keyed by the shard. The active process holds the lock; the standby
blocks waiting on it and does not write anything. When the active process dies,
Postgres releases the lock and the standby acquires it, resuming from the same
`stream_state` cursor the active process left behind — no double-writes and no
lost progress.

```sh
# Active indexer for shard 0/4
lens index --shard 0/4

# Standby on another host or container, same shard
lens index --shard 0/4
```

In compose, run a second set of indexer services with the same `--shard`
values (for example `indexer-0-standby` with `--shard 0/4`). The standby logs
that it is waiting for the shard lock and becomes active when the primary
exits. Advisory locks are a Postgres feature; the SQLite backend has no
equivalent and should not be run with duplicate shards.

## Rotating RPC credentials with SIGHUP

To rotate an RPC provider's API key without restarting the indexer (and paying
the catch-up cost), send `SIGHUP` to the indexer process. On `SIGHUP` the
indexer re-reads RPC URLs and headers from config and environment and swaps the
client between pages, so the next request uses the new credentials.

```sh
# Update the environment or config file with the new key, then:
kill -HUP "$(pgrep -f 'lens index')"
```

With Docker Compose:

```sh
docker compose -f docker-compose.postgres.yml kill -s HUP indexer
```

The swap happens at a page boundary, so in-flight requests finish with the old
credentials and subsequent requests use the new ones. If the new configuration
is invalid, the indexer logs the error and keeps using the previous client.

## Backup and restore

Use the standard Postgres tools. Take a consistent logical dump while the
indexer is running:

```sh
# Dump the whole database in custom format
docker compose -f docker-compose.postgres.yml exec -T db \
  pg_dump -U lens -Fc lens > lens-$(date +%Y%m%d).dump
```

Restore into a fresh database:

```sh
# Create the target database, then restore
docker compose -f docker-compose.postgres.yml exec -T db \
  createdb -U lens lens_restored

docker compose -f docker-compose.postgres.yml exec -T db \
  pg_restore -U lens -d lens_restored --no-owner < lens-20240101.dump
```

For a physical backup of a large deployment, use `pg_basebackup` against the
primary instead of `pg_dump`.

## Moving data from SQLite

### `lens store copy` (recommended)

```sh
lens store copy --from sqlite:./data/lens.db --to postgres:postgres://lens:lens@localhost:5432/lens
```

What it copies, in this order:

1. **Contract specs**, so a target with `LENS_TYPED_FIELD_INDEX=1` indexes
   typed fields as rows arrive.
2. **Events**, in event-id order, in batches (`--batch-size`, default 500, max
   1000). Each batch is one target transaction.
3. **Stream cursors** (`stream_state`), copied last, so an indexer pointed at
   Postgres resumes where the SQLite indexer stopped.

The target is migrated first. Labels are not in the database: they live in the
labels file (`LENS_CONTRACT_LABELS`) and carry over unchanged when you point the new
deployment at the same file.

**Resuming.** After every batch the copy saves a checkpoint in the target's
`stream_state` under `copy:<source>`. If it fails part-way (network, disk,
Ctrl-C), run the same command again: it resumes after the last committed batch.
Every write is idempotent on the event id, so a batch that was written but not
checkpointed is harmlessly skipped. You can delete the `copy:` row afterwards;
indexers ignore it.

**Verification.** Unless you pass `--skip-verify`, the command recounts both
sides and compares a SHA-256 over every event's raw XDR in id order. It exits 1
on any mismatch. Stop the indexer writing to SQLite before copying, or the
counts will differ by whatever arrived in the meantime. Expect the verify pass
to take about as long as reading the database once.

### Export and import

If you already have a SQLite database, you can also export it with the CLI and
import it into Postgres. The export is the portable form of the `events` and `stream_state`
tables.

```sh
# 1. Export from the existing SQLite database
lens export lens-export.jsonl --db ./data/lens.db

# 2. Point at Postgres and import
LENS_DATABASE_URL="postgres://lens:lens@localhost:5432/lens" \
  lens import lens-export.jsonl

# 3. Verify the row counts match
lens doctor
```

Import is idempotent — it uses the same `INSERT OR IGNORE` semantics on the
event id as the indexer, so re-running it after a partial import is safe. The
imported `stream_state` cursors let the indexer resume where SQLite left off,
provided the cursors are still within RPC retention (about 7 days).
