# Transaction source accounts

`getEvents` tells you which transaction emitted an event, but not who sent it.
"Which events did account G… trigger?" needs the transaction's source account,
which is in the transaction envelope that `getTransaction` returns.

`lens index` can record it. It is **off by default** because of the extra RPC
load:

```bash
LENS_TX_SOURCES=true lens index -c <contract>
```

## What it costs

- **One `getTransaction` call per new transaction.** Not one per event: a
  transaction that emits twenty transfers is looked up once. On a contract
  where most transactions emit one or two events, expect roughly one extra
  call per event, which can double your RPC requests. Check your provider's
  limits before turning it on for a busy contract or a topic-only stream.
- Lookups run 4 at a time per page, and the last 10,000 sources are cached in
  memory. Hashes already recorded in the database are not looked up again,
  so a restart or a replayed page costs nothing more.
- `lens_tx_source_lookups_total` on `/metrics` counts every call.

## What is recorded

One row per transaction in the `transaction_sources` table (schema v13):
`tx_hash`, `source_account` and `ledger`, indexed by account. Join it to
`events` on `tx_hash`:

```sql
SELECT e.* FROM events e
JOIN transaction_sources s ON s.tx_hash = e.tx_hash
WHERE s.source_account = 'G…'
ORDER BY e.id;
```

- For a **fee bump**, the source is the inner transaction's source (the account
  that acted), not the fee payer.
- A **muxed** source (`M…`) is stored as its base `G…` account, so an
  account's events are found together whatever muxed id it used.

## Limits

- Best effort: a lookup that fails is logged and that page's sources are
  skipped, so the extra RPC never holds indexing up. A transaction the node no
  longer retains (`NOT_FOUND`) has no source.
- Only transactions indexed while it is on get a source. Turning it on later
  does not look up older ones.
- Pruning events leaves their `transaction_sources` rows in place; they are
  small, one per transaction.
- The REST and GraphQL APIs do not filter by source account yet. Query the
  table directly, as above.
