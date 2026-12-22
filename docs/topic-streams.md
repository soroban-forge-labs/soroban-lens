# Indexing by topic across all contracts

`getEvents` can filter by topic alone, for example every SEP-41 `transfer` on
the network. Lens supports that as a stream with topic filters and no contract
id: every contract whose events match is indexed.

```bash
# Standalone ingest: every transfer, from any contract, as NDJSON
soroban-lens-ingest --topic sym:transfer --topic '*' --topic '*'

# Full indexer: leave LENS_CONTRACT_IDS / -c empty and set the topics
lens index --topic sym:transfer --topic '*' --topic '*'
```

The RPC matches a filter against events whose topic has exactly as many
segments as the filter, so pad with `*` to the length the events have. A SEP-41
`transfer` has three segments (`transfer`, from, to); the Stellar Asset Contract
adds a fourth (the asset).

## How the stream behaves

- **One stream, one cursor.** A topic-only stream is a single stream (shown as
  contract `*`). Its saved position is keyed to the RPC host and the topic
  filters, so changing `--topic` starts a new stream rather than resuming this
  one partway through different history.
- **Dedupe** works on event ids, which are unique across contracts, so a replayed
  page is dropped the same way as for a contract stream.
- **Stored per contract.** Each event keeps its own `contractId`, so the API
  and `lens_events_ingested_total{contract}` break the stream down by contract
  as usual. The metric's label cap (50 contracts, then `other`) applies.
- **Factories** are not followed on a topic-only stream: it already sees every
  contract.

## Warning: volume on mainnet

A common topic such as `transfer` matches a large share of all mainnet
activity. A topic-only stream can store far more events, and use far more RPC
quota and disk, than a stream over a few contracts. The ingest CLI warns when it
is started without a contract on mainnet. Before running one there:

- narrow the filter with more segments (a fixed `from` or `to` address in place
  of `*`) where you can;
- check your RPC provider's request quota, and set a size target for the
  database (`LENS_MAX_DB_SIZE_BYTES`);
- start from a recent ledger (`--start-ledger`) rather than the start of the
  node's retention window.
