# Troubleshooting

Start here:

```bash
npm run doctor -- -c <YOUR_CONTRACT_ID>
# or, in Docker
docker compose run --rm doctor
```

It checks Node, the data directory, the database and the RPC endpoint, and
prints a specific fix for anything that fails.

---

## Nothing appears in the UI

**Is the API reachable?**

```bash
curl http://localhost:8080/health
```

No response means the API is not running, or the UI is pointed somewhere else.
The UI's status bar shows which URL it is using.

**Is the indexer making progress?**

```bash
curl http://localhost:8080/status | jq '.streams'
```

A `ledger` that climbs on each call means it is working. If `streams` is empty,
the indexer has not written a cursor yet — check its logs
(`docker compose logs indexer`).

**Is the contract actually emitting?** A quiet contract looks identical to a
broken indexer. Confirm against the RPC directly:

```bash
curl -s -X POST https://soroban-testnet.stellar.org \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getEvents","params":{
        "startLedger": 4697000,
        "filters":[{"type":"contract","contractIds":["<YOUR_CONTRACT_ID>"]}],
        "pagination":{"limit":5}}}' | jq '.result.events | length'
```

`0` means there is nothing to index, and soroban-lens is behaving correctly.

**Is it still working through history?** From a cold start the indexer walks
forward from ~7 days ago before reaching live events. Set `LENS_START_LEDGER`
near the current ledger to skip ahead.

---

## "start ledger is before the oldest ledger retained by this node"

The cursor has aged out of the RPC's retention window (~120 960 ledgers, about
7 days). The indexer handles this by itself: it logs the gap and restarts from
`oldestLedger`.

**The events in the gap are gone.** No RPC node can serve them. If continuous
history matters, keep the indexer running, or ingest from an archive — which
v0.1 does not do.

---

## `lens doctor` fails on the RPC check

**testnet/futurenet:** check network access and that `LENS_RPC_URL` is right.
The public endpoint is `https://soroban-testnet.stellar.org`.

**mainnet:** there is no free public mainnet RPC with useful retention. Set
`LENS_RPC_URL` to your own node or a commercial provider. This is the single
most common mainnet mistake.

---

## RPC requests must go through a corporate proxy

The RPC client honours the standard proxy environment variables:

- `HTTPS_PROXY` — used for `https://` RPC endpoints (the usual case).
- `HTTP_PROXY` — used for plain `http://` endpoints.
- `NO_PROXY` — comma-separated hosts (or suffixes) that bypass the proxy, e.g.
  `localhost,127.0.0.1,.internal.example.com`.

Set them for the indexer process (or the container):

```bash
export HTTPS_PROXY=http://proxy.corp.example.com:3128
export NO_PROXY=localhost,127.0.0.1
npm run indexer -- -c <YOUR_CONTRACT_ID>
```

To verify routing, point `HTTPS_PROXY` at a local proxy and watch its access
log while the indexer starts:

```bash
HTTPS_PROXY=http://127.0.0.1:8888 npm run doctor -- -c <YOUR_CONTRACT_ID>
```

You should see a `CONNECT` request for the RPC host. If nothing appears, the
variable is not reaching the process (a common cause is setting it only in your
shell while the indexer runs in Docker — pass it with `-e HTTPS_PROXY=...` or
in `docker-compose.yml`). If the request fails with a proxy error, check that
`NO_PROXY` is not accidentally matching the RPC host.

---

## Certificate errors against a private RPC node

Symptom: `lens doctor` or the indexer fails with something like
`UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `SELF_SIGNED_CERT_IN_CHAIN` or
`unable to get local issuer certificate`. The node is signed by an internal CA
that Node does not trust by default.

Two ways to fix it:

**1. `rpc.caFile` (recommended).** Point the config at a PEM file containing
the CA certificate(s) for the RPC endpoint:

```json
{
  "rpc": {
    "url": "https://rpc.internal.example.com",
    "caFile": "/etc/ssl/certs/corp-root-ca.pem"
  }
}
```

The CA is loaded for RPC requests only; it does not change trust for anything
else the process does.

**2. `NODE_EXTRA_CA_CERTS`.** Node's built-in escape hatch, which appends a CA
to the default trust store for the whole process:

```bash
export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/corp-root-ca.pem
```

Use this when you cannot edit the config, or when other outbound HTTPS calls
need the same CA. Note that Node reads it once at startup, so it must be set
before the process starts (and passed into the container with `-e`).

If the error persists, confirm the file is PEM (not DER) and contains the full
chain up to the root, and check that the hostname in the certificate matches
the host in `rpc.url`.

---

## RPC requests hang or time out

Each RPC request has its own timeout, separate from the retry budget, so a
single stalled request cannot block a stream indefinitely. The default is
`rpc.requestTimeoutMs: 30000` (30 seconds).

```json
{
  "rpc": {
    "requestTimeoutMs": 15000
  }
}
```

When the timeout expires the request is aborted and treated as a retryable
error, so the normal retry/backoff logic takes over. Lower it if your node is
fast and you want failures detected sooner; raise it for slow or heavily loaded
nodes. If you see repeated timeout warnings, the node is the usual culprit —
check its load and whether a proxy is adding latency.

---

## Periodic summary log

At `info` level the indexer logs one summary line per stream on a fixed
interval, so you can tell at a glance that it is alive and how far behind it is:

```
stream CABC... summary: 42 events indexed, ledger 4697123, lag 12 ledgers
```

The interval is configurable (`log.summaryIntervalMinutes`, default 5 minutes).
Set it to `0` to disable the summary. If the lag keeps growing, the indexer is
not keeping up with the chain — see the RPC check above.

---

## `Cannot find module 'node:sqlite'`

Node is too old. soroban-lens needs **22.13+** — that is the version where
`node:sqlite` became usable without the `--experimental-sqlite` flag. On 22.12
and earlier the module does not exist at all and you get
`ERR_UNKNOWN_BUILTIN_MODULE`.

```bash
node --version
```

The Docker images use Node 26, so `docker compose up` sidesteps this entirely.

---

## Contract id rejected

A contract id is `C` followed by 55 characters (`A–Z`, `2–7`), 56 total.

An id starting with `G` is an **account**, not a contract. Accounts do not emit
contract events. If you have an asset rather than a contract, derive its
Stellar Asset Contract id:

```js
import { Asset, Networks } from '@stellar/stellar-sdk';
Asset.native().contractId(Networks.TESTNET);
// CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC
```

---

## Database is locked / disk I/O error

SQLite needs real file locking. It misbehaves on some network filesystems
(NFS, certain Docker bind mounts on macOS/Windows). Put the database on a local
volume — which is what `docker-compose.yml` does with the named `lens-data`
volume.

The API's mount **cannot be read-only**: WAL mode writes `-wal` and `-shm`
sidecars even when only reading.

---

## `lens doctor` warns about clock skew

`ledgerClosedAt` is converted to a Unix timestamp on insert, and `fromTime` /
`toTime` filter on it, so a local clock that is wrong makes time-based queries
misleading. `lens doctor` (and the indexer at startup) compare the local clock
with the latest ledger's close time and warn beyond `LENS_CLOCK_SKEW_THRESHOLD_SECONDS`
(default 60).

- Sync the machine's clock with NTP (`chrony`, `systemd-timesyncd`, or the host's
  clock when running in a container).
- If the clock is right, the RPC node may be lagging the network — a node that
  is behind looks like a clock that is ahead.
- Ledgers close about every 5 seconds, so a few seconds of difference is normal.

## Large numbers look wrong

Decoded integers are **strings**, on purpose:

```json
{ "type": "i128", "value": "4300000000" }
```

`i128`/`u128` exceed `Number.MAX_SAFE_INTEGER`, so a JSON number would lose
precision silently on large transfers. Use `BigInt(value)` for arithmetic. If
an amount is off by a rounding error somewhere, a `Number()` conversion is the
first thing to look for.

---

## A contract's topics look truncated

They are not — the full topic array is always stored. But *filtering* only
covers the first four positions, because that is what the RPC's topic filter
supports. Events with five or more topics exist (the fixture has real ones);
filter on a prefix and narrow the rest client-side.

---

## The UI warns about a network mismatch

The API reported a different `network` from the label you selected. One of the
two is misconfigured: the indexer's `LENS_NETWORK`, or the label in
`LENS_WEB_NETWORKS`. Worth fixing rather than dismissing — it is how testnet
data ends up being read as mainnet.

---

## Changing the API URL does not affect the UI

Vite inlines `VITE_*` variables at **build time**, so a dev server or a
hand-built bundle needs rebuilding after a change.

In Docker the network list is the exception: the web container writes
`/networks.json` from `LENS_WEB_NETWORKS` when it starts, so recreating it is
enough:

```bash
docker compose up -d web
```

If the switcher still shows the old list, open `http://localhost:5173/networks.json`
— it is what the UI loaded — and check `docker compose logs web` for the
`lens:` lines that say what was listed and why.

---

## Starting over

```bash
docker compose down -v          # drops the volume, and all indexed data
# or, locally
rm -rf data/
```

The cursor lives in the same database, so this re-indexes from scratch.

Anything older than the RPC's retention window (about seven days) cannot be
re-indexed. Take a `lens backup` first if you might want it back. See
[backup.md](./backup.md).
