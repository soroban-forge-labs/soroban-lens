# `@soroban-lens/cli` — Module 5: Deployment, Docs & DX

Owner: **Person E** (together with [`deploy/`](../../deploy) and [`docs/`](../../docs))

The `lens` command: preflight checks, the indexer runner, and fixture seeding.
This is the operator-facing surface of the project.

## Deliverable

A newcomer with Docker installed gets a working instance without reading source
code:

```bash
cp .env.example .env
docker compose up          # runs lens doctor first, then indexer + api + web
```

## Commands

```bash
lens doctor    # preflight: Node, data dir, database, RPC, contract ids
lens index     # run the pipeline: ingest -> decode -> store
lens seed      # load the committed testnet fixture
lens stats     # what is in the database
lens tail      # follow new events as they are indexed
lens spec      # contract specs for typed events: list | fetch | import | refresh
```

Run them from the repo with `npm run doctor`, `npm run index`, `npm run seed`.

Set `LENS_METRICS_PORT=9090` when running `lens index` to enable Prometheus
metrics. `LENS_METRICS_HOST` defaults to `127.0.0.1`; metrics are disabled when
no port is configured. See [monitoring](../../docs/metrics.md) for scraping and alerts.

### `lens doctor`

Checks the things that otherwise fail silently ten minutes later, and prints a
fix for each failure:

```
lens doctor

  ✔  Node.js version  v26.4.0
  ✔  Data directory   /app/data is writable
  ✔  Database         /app/data/lens.db: writable, schema v1, 100 event(s), ledgers 4576514..4695324
  ✔  Soroban RPC      testnet https://soroban-testnet.stellar.org — healthy, ledger 4697651, retains 120959 ledgers (~7d)
  ✔  Contract IDs     1 configured

  All checks passed. Run `lens index` to start indexing.
```

Exit code is `1` if any check failed, `0` otherwise — warnings do not fail it.
That is what lets `docker-compose.yml` gate the indexer and API behind
`service_completed_successfully`, so nothing starts into a broken environment.

The database check performs a real **write** probe, not a read: a read-only
volume or a full disk only shows up on write, and that is exactly the failure
worth catching before the indexer starts.

`lens doctor` also lists **ingestion gaps**: ledgers a stream skipped because the
RPC node had already dropped them by the time the indexer resumed (it keeps
about 7 days). Each gap is shown with its ledger range; gaps an archive
(`LENS_ARCHIVE_URL`) backfilled are listed as such and do not warn.

```
  !  Ingestion gaps   1 open: ledgers 4500001..4576357 (76357 ledgers) on CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC
     ↳ The RPC node had dropped these ledgers before the indexer read them, so their events are missing. …
```

#### `lens doctor --fix`

Applies the failures that have one obvious remedy, prints each action, then
runs the usual report:

```
lens doctor --fix

  +  created .env from .env.example (docker compose reads it; review LENS_CONTRACT_IDS)
  +  created data directory ./data
```

It only ever adds what is missing: `.env` is never overwritten, the database is
only migrated forward, and nothing is deleted. Network settings — RPC URL,
headers, contracts — are choices rather than fixes, so it leaves those to the
report's advice. A fresh clone reaches a passing report from this one command.

### `lens tail`

Follows events as the indexer writes them, without the API or a browser:

```bash
lens tail -c CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC --topic transfer
# 12:01:07  L4695317  CDLZ…GCYSC  transfer  GBYR…JQHHT  GDVF…B5GSA  "native"  =  11000000

lens tail --topic transfer --json | jq -r '.value.value'
```

Filters are the API's, with the API's rules: `--topic` (positional prefix,
repeatable, `*` for any one position), `--address`, `--tx-hash`, `--search`,
`--successful-only`. It starts at the newest event; `--from-ledger` or
`--from-time` replays matching history from that point first. `--json` writes
one complete event per line; the readable form is coloured on a terminal and
honours `NO_COLOR`/`FORCE_COLOR`. `--max-events <n>` stops after `n`.

It reads the database directly (`--db`, `LENS_DB_PATH`), so it runs wherever
the indexer's database is reachable: next to `lens index`, or inside the
container with `docker compose exec indexer node packages/cli/dist/bin.js tail`.

### `lens spec refresh`

Re-fetches the spec for every contract in `contract_specs` — after a contract
upgrade, or once an RPC that failed earlier is back — instead of looping over
`lens spec fetch -c <id>` in a shell:

```bash
lens spec refresh                 # every stored contract
lens spec refresh --only-missing  # only contracts with no spec or an errored fetch
```

Fetches run with a concurrency limit, and a summary of refreshed, skipped and
failed contracts is printed at the end.

A refresh that finds a contract on new Wasm keeps the old spec for the events
emitted before the upgrade (#157). `lens spec versions -c <id>` lists each Wasm
version and the ledger it starts at; `lens spec import -c <id> <wasm>
--from-ledger <n>` records a version from a known ledger, for an upgrade whose
ledger the store could only estimate. See
[docs/typed-events.md](../../docs/typed-events.md#contract-upgrades).

## Configuration precedence

Flags beat environment beats the config file beats defaults — so compose can set
the environment while a developer overrides one value on the command line, and a
checked-in `lens.config.json` can carry the deployment's contracts, headers and
retry settings instead of a long env block.

`lens.config.json` is optional and uses the same keys as the `LENS_*` variables.
A `contractIds` entry can be an object instead of a string, to give that contract
its own idle poll interval; contracts without one use `pollIntervalMs`:

```json
{
  "contractIds": [
    { "id": "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC", "pollIntervalMs": 1000 },
    "CA6F5E42TCRGPMDXU33WGMXAADPNEKOIZETAWSKYKAWNHESQQ2MTLSCC"
  ],
  "pollIntervalMs": 60000,
  "pollJitter": true,
  "maxConsecutiveFailures": 10
}
```

`pollJitter` (`LENS_POLL_JITTER`, on by default) spreads each wait by up to ±10%.
`maxConsecutiveFailures` (`LENS_MAX_CONSECUTIVE_FAILURES`, 0 by default) stops a
contract's stream after that many failed polls in a row, marks it `failed` on
`/status` with its last error, and leaves the other streams running.

It is resolved in [`src/config.ts`](./src/config.ts), so every command picks it
up. The JSON Schema is published in [`docs/`](../../docs). Every variable is
documented in [`.env.example`](../../.env.example).

## Where the modules meet

[`src/indexer.ts`](./src/indexer.ts) is the only file where Module 1 and
Module 2 touch. It passes `RawEvent[]` from the poller straight into
`insertEvents(RawEventInput[])`.

Nothing is converted, because the two types are structurally identical by
design. **If that line ever stops type-checking, the data contract has
drifted** — that compile error is the guard rail. Fix the types, do not add a
cast.

`StoreBackedCursors` adapts `EventStore` to Module 1's `CursorStore`, so resume
state lives in the same database as the events: one file to back up, one file to
delete when starting over, and the API can report indexer lag from `/status`
without reading Module 1's cursor files.

## Tests

```bash
npm test -w @soroban-lens/cli
```

13 tests, no network. The RPC check is exercised against an unresolvable
hostname, so the result is the same whether or not CI has network egress.
