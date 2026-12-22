# `@soroban-lens/ingest` — Module 1: Ingestion & RPC Client

Owner: **Person A**

Talks to a Soroban RPC node, pulls contract events, and keeps track of where it
got to. It knows nothing about SQL, HTTP, or XDR decoding — it hands the rest of
the system the exact bytes the network produced.

## Deliverable

```bash
npm run build -w @soroban-lens/ingest

node packages/ingest/dist/bin.js \
  -c CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC \
  --max-events 5 --no-resume
```

Raw events, one JSON object per line, on stdout. Logs go to stderr, so
`| jq` works without filtering noise out first.

## The interface other modules depend on

One type, [`RawEvent`](./src/types.ts). It mirrors an entry of the `events`
array from the RPC's [`getEvents`](https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getEvents)
method with the default `xdrFormat: "base64"`:

```ts
interface RawEvent {
  id: string;                        // "0020166232959352832-0000000000"
  type: 'contract' | 'system';
  ledger: number;
  ledgerClosedAt: string;            // RFC3339
  contractId: string;                // "C..." StrKey
  topic: string[];                   // base64 XDR ScVals, NOT decoded
  value: string;                     // base64 XDR ScVal, NOT decoded
  txHash: string;
  transactionIndex: number;
  operationIndex: number;
  inSuccessfulContractCall: boolean;
}
```

**Module 2 does not import this package.** It declares a structurally identical
input type of its own, so Person A and Person B never block each other on a
build. That duplication is deliberate; the price is that changing `RawEvent` is a
breaking change for the whole pipeline and needs a heads-up in `CONTRIBUTING.md`.

## Library use

```ts
import { LensRpcClient, EventPoller, FileCursorStore, resolveNetwork } from '@soroban-lens/ingest';

const network = resolveNetwork('testnet');
const client = new LensRpcClient({ rpcUrl: network.rpcUrl });

const poller = new EventPoller(
  { contractIds: ['CDLZ...'], pageSize: 200, pollIntervalMs: 2000 },
  { client, cursors: new FileCursorStore('./data') },
);

for await (const batch of poller.stream()) {
  console.log(batch.events.length, 'events through ledger', batch.progress.ledger);
}
```

`stream()` runs until the `AbortSignal` you pass fires. It is an async
generator, so backpressure is free: the poller does not fetch the next page
until you have finished with the current one.

## Behaviour worth knowing

**Delivery is at-least-once.** The cursor is saved only *after* the consumer
comes back for the next page. A crash mid-write replays the last batch instead
of losing it. Module 2 deduplicates on the event id, so replay is harmless —
but any other consumer has to expect duplicates.

**Cursor and ledger range are mutually exclusive.** The RPC rejects a request
carrying both `cursor` and `startLedger`. The client enforces this before the
request goes out, rather than letting the node return a confusing error.

**Retention is about 7 days.** Nodes keep ~120 960 ledgers. Two consequences:
a `startLedger` older than the window is clamped to `oldestLedger` with a
warning, and a stored cursor that has aged out triggers a restart from
`oldestLedger` — with a log line saying the gap is unrecoverable from that node,
because it is. Long backfills need an archive source, not an RPC node.

**A cursor that falls out of retention is a recorded gap.** When a saved cursor
is refused as out of range, the poller logs the missing ledgers (from the saved
position to the node's oldest ledger), reports them through `onGap`, and
carries on from the oldest ledger. With an `archive` source it first reads the
missing ledgers from the archive and reports the gap again as backfilled. Only
the stream whose cursor aged out restarts; its siblings keep their positions.

**Each contract is scheduled on its own.** A contract with history pending pages
straight on; an idle one waits its own interval (`pollIntervalMs`, or its entry
in `streamPollIntervalMs`) before it is asked again. Every idle wait carries up
to ±10% of random jitter (`pollJitter`, 0 to turn off; `random` to seed it), so
contracts on the same interval do not reach the node at the same instant.

**A stream can be stopped after repeated failures.** With
`maxConsecutiveFailures` set, a stream whose polls fail that many times in a row
is stopped and reported through `onStreamFailed`, while the others carry on; a
success resets the count. Unset, exhausted retries are retried forever and any
other error ends the stream, as before.

**A restart checks the window before it fetches.** Every saved cursor carries
the window the node reported when it was written (`CursorState.retention`). On
resume the poller compares that with what the node holds now: if the node moved
its oldest ledger past the saved position, the warning names the lost ledger
range and the restart that follows, before any `getEvents` call goes out. The
comparison works without a snapshot — a cursor written before this existed, or
by a `CursorStore` that does not persist `retention`, is judged by its saved
ledger alone.

**Retries use full jitter.** `delay = random(0, min(maxDelay, base · 2ⁿ))`.
Full rather than equal jitter, so several indexers restarting against the same
node do not resynchronise into a thundering herd.

**Five contract ids per filter.** The RPC caps it. `buildFilters()` chunks
larger sets across multiple filters automatically.

## Configuration

| Flag | Env | Default |
|---|---|---|
| `--contract`, `-c` | `LENS_CONTRACT_IDS` (comma separated) | *required* |
| `--network`, `-n` | `LENS_NETWORK` | `testnet` |
| `--rpc-url`, `-r` | `LENS_RPC_URL` | the network preset |
| `--cursor-dir` | `LENS_DATA_DIR` | `./data` |
| `--start-ledger` | — | oldest retained ledger |
| `--page-size` | — | `200` (max `10000`) |
| `--poll-interval` | — | `2000` ms |
| `--poll-max-interval` | `LENS_POLL_MAX_INTERVAL_MS` | `30000` ms |
| `--stalled-threshold` | `LENS_STALLED_THRESHOLD_MS` | `60000` ms |
| `--once` | — | off — exit once caught up |
| `--no-resume` | — | off — ignore stored cursors |
| `--max-events` | — | unlimited |
| `--max-rps` | `LENS_RPC_MAX_RPS` | no cap |
| `--log-level` | `LENS_LOG_LEVEL` | `info` |

`mainnet` has no free public RPC with useful retention. Set `LENS_RPC_URL` to
your own node or a provider before pointing this at mainnet.

The base poll interval is used after a page containing events. Consecutive
empty pages double the idle wait, capped at `--poll-max-interval`. An event
resets the wait to the base interval. Set the cap equal to the base interval
to retain the fixed-interval behaviour.

`--max-rps` caps requests per second to the RPC provider across every contract
stream together, retries included, so adding contracts does not multiply the
load past a paid plan's quota. Requests over the cap wait for their turn; none
fail because of it. Time spent waiting shows on /metrics as
`lens_rpc_rate_limit_wait_seconds_total`.

`--log-level debug` writes one line per `getEvents` page to stderr, for telling a
slow RPC node from a slow store:

```
[ingest] debug getEvents stream=CDLZ…CYSC latency_ms=412 events=200 ledgers=4695317..4695388
```

`stream` is the contract the page was for (`*` when unfiltered), `latency_ms`
covers the whole call including retries and rate-limit waits, and `ledgers` runs
from the first to the last event (to the node's tip on an empty page). Nothing
extra is written at `info`.

## Tests

```bash
npm test -w @soroban-lens/ingest
```

No network required. The poller tests drive a scripted fake RPC client, which is
how retention-window recovery and cursor resumption get tested at all — you
cannot make a real node forget a ledger on demand.

## Prometheus metrics

Use `--metrics-port 9090` to enable `/metrics`, or set `LENS_METRICS_PORT=9090`.
`--metrics-host` / `LENS_METRICS_HOST` defaults to `127.0.0.1`.
Metrics are disabled by default. For embedded consumers, pass the same
`IngestMetrics` instance to `LensRpcClient` and `EventPoller`, and manage the
endpoint with `startMetricsServer` and `closeMetricsServer`.
See [monitoring documentation](../../docs/metrics.md) for metric semantics,
a Prometheus scrape configuration, and sample lag alerts.


### Historical archives and RPC failover

Set `LENS_RPC_URLS` to a comma-separated, ordered list of Soroban RPC endpoints. The indexer health-checks the active endpoint, fails over after repeated errors, probes the primary for recovery, and retries a provider-local cursor before overlapping from the last committed ledger. This keeps the cursor in the shared store while avoiding an assumption that opaque cursors are portable between nodes.

Set `LENS_ARCHIVE_URL` to a Stellar history archive root when a start ledger predates RPC retention. The CLI backfills the archived range before starting the live RPC tail. `lens doctor` reports the archive coverage separately from each RPC provider.

## Recording RPC traffic

The poller tests drive scripted fake clients. That covers responses someone
thought to write; a recording covers responses the node actually produced —
real cursor formats, real close-time strings, real error bodies.

`RpcRecorder` wraps a `LensRpcClient` and captures each `getHealth` /
`getNetwork` / `retention` / `getEvents` request/response pair.
`RecordedRpcClient` replays such a file with no network. The
`a poller runs end to end from a committed recording` test (#143) uses
[`fixtures/testnet-getevents-recording.json`](../../fixtures/testnet-getevents-recording.json)
to prove this works.

### Refresh the committed recording

When the fixture is stale, regenerate it from a live node. The command runs
the same startup sequence the poller uses — `getNetwork` (and refuses if the
node is on a different network than `--network`), then `retention`, then a
bounded `getEvents` walk — and writes the fixture:

```bash
npm run record-fixture -w @soroban-lens/ingest -- \
  -c CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC \
  --start-ledger 4695000 --end-ledger 4695400 --page-size 2 \
  -o fixtures/testnet-getevents-recording.json
```

RPC nodes retain ~7 days of history. If those ledgers are gone from the live
node the command will fail; pick a recent `--start-ledger` from
`getLatestLedger` instead, and update `fixtures/README.md`'s coverage note.

### Use a recording in a test

```js
import { RecordedRpcClient, EventPoller } from '@soroban-lens/ingest';

const client = await RecordedRpcClient.load('fixtures/testnet-getevents-recording.json');
const poller = new EventPoller(
  { contractIds: ['CDLZ...'], startLedger: 4695000, endLedger: 4695400, pageSize: 2 },
  { client },
);
```

`RecordedRpcClient` satisfies `RpcReadClient`, which is what `EventPoller`
is typed against. Replay is FIFO per method, so the same call sequence
yields the same responses.

**`--type` is `contract` or `system`, not `diagnostic`.** Diagnostic events
are no longer returned by `getEvents` since Protocol 23 — the node only exposes
them through `getTransaction`'s `diagnosticEventsXdr`, and only when
`ENABLE_SOROBAN_DIAGNOSTIC_EVENTS=true` is set. The flag and `EventType` were
narrowed to match (#144); a request for `--type diagnostic` is now rejected at
argument parsing rather than silently returning an empty stream forever.
