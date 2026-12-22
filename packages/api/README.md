# `@soroban-lens/api` — Module 3: Query API

Owner: **Person C**

Read-only HTTP API over the indexed events. Depends on Module 2's `EventStore`
trait and nothing else — it never touches SQLite or the RPC directly.

## Deliverable

```bash
npm run build -w @soroban-lens/api
node packages/api/dist/bin.js --db ./data/lens.db --port 8080

curl "localhost:8080/contracts/CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC/events?limit=50"
```

## Routes

| Route | Purpose |
|---|---|
| `GET /health` | Liveness + a real write probe against the store. `503` when degraded. |
| `GET /stats` | Row counts, indexed ledger range, schema version. |
| `GET /status` | Stats plus every ingest stream's saved cursor, `lagLedgers` and `sampleAgeSeconds` — indexer lag without asking the RPC. |
| `GET /contracts` | Indexed contracts, most recently active first. |
| `GET /contracts/{id}/events` | Events for one contract. |
| `GET /contracts/{id}/activity` | Event counts per `minute`/`hour`/`day` bucket: `?bucket=hour&from=…&to=…`. Empty buckets are omitted. |
| `GET /contracts/{id}/topics` | Distinct first-topic values, ranked by frequency. |
| `GET /contracts/{id}/spec` | Where the contract's spec came from and which events it declares. `404` before any lookup. |
| `GET /events` | Events across all contracts. `Accept: text/csv` (or `?format=csv`) returns the same CSV as the export path; `Accept: application/x-ndjson` streams NDJSON. |
| `GET /events/stream` | Live events as Server-Sent Events, same filters as `/events` plus `contractId`. |
| `GET /events/{id}` | One event by RPC event id. |
| `GET /openapi.json` | The spec below, served from disk. |
| `GET`/`POST /graphql` | Optional GraphQL over the same data. **Off by default** — see below. |
| `POST`/`GET /webhooks`, `GET`/`DELETE /webhooks/{id}`, `GET /webhooks/{id}/dead-letters` | Optional webhook subscriptions. **Off by default** — see below. |

Every event-returning route accepts `?fields=id,ledger,topics,value` to return only
those event properties. Omitted, every property is returned. `topicsXdr` and
`valueXdr` roughly double the payload, so leaving them out shrinks it. Unknown
names are a `400`.

Query parameters on the two event-list routes: `limit` (1–1000, default 50),
`cursor`, `direction` (`forward`/`backward`), `order` (`asc`/`desc`), `topic` (repeatable), `fromLedger`,
`toLedger`, `txHash`, `successfulOnly`.

### Streaming NDJSON

Send `Accept: application/x-ndjson` to either event-list route to get every
matching event, one JSON object per line, paged internally by keyset so memory
stays flat for any range:

```sh
curl -sH 'Accept: application/x-ndjson' 'http://localhost:8080/events?fromLedger=4695000' \
  | jq -c 'select(.trailer == null) | {id, ledger}'

# did the row cap cut it short?
curl -sH 'Accept: application/x-ndjson' http://localhost:8080/events | tail -n 1 | jq .trailer
# { "rows": 1000000, "capped": true, "cap": 1000000 }
```

The last line is always `{"trailer":{"rows":N,"capped":bool,"cap":N}}`. The cap
is `LENS_NDJSON_MAX_ROWS` (default 1,000,000); `capped: true` means more events
matched. `?limit=` bounds the stream too, and `?format=json` overrides `Accept`.

### Lag on `/status`

Each stream carries `latestLedger` and `latestLedgerSeenAt` — the RPC's tip as
the indexer last saw it — plus `lagLedgers` (tip minus `ledger`) and
`sampleAgeSeconds`. The API never contacts the RPC. A stopped indexer keeps its
last `lagLedgers`, but `sampleAgeSeconds` keeps growing, so "0 behind, 120 s ago"
is distinguishable from "0 behind, now". Both are `null` until the indexer has
saved a sample.

### Store backend on `/status`

`/status` also carries `store: { backend, schemaVersion }` — `backend` is
`sqlite` or `postgres` — so a deployment can be identified from outside without
shell access.

### Errors as problem details

Errors are `{ "error": { code, message, parameter?, requestId? } }`. Send
`Accept: application/problem+json` to get RFC 9457 instead —
`{ type, title, status, detail, code, parameter?, requestId? }` with
`Content-Type: application/problem+json`.

Every event-returning route adds a `typed` field to events whose contract has
a spec and whose shape matches one of its declared events — the event's name
and its named, typed fields. It sits next to the generic `topics`/`value`,
never in place of them, and is simply absent otherwise. Typed views are
computed at read time from the stored raw XDR, so a spec fetched today applies
to events indexed last week.

### Empty pages: unknown contract vs. no events

`GET /contracts/{id}/events` distinguishes three cases that used to look alike:

| Situation | Response |
|---|---|
| The contract has never been seen (not indexed, or not a real contract) | `404` |
| The contract is indexed but nothing matches the filters | `200`, `events: []` and `emptyReason: "no_matching_events"` |
| The contract is indexed and has matching events | `200`, no `emptyReason` |

The web UI's empty state uses the distinction.

## GraphQL (optional)

Disabled by default: `/graphql` answers `404` until you start the API with
`LENS_GRAPHQL=1`. It is read-only and sits over the same `EventStore` as the REST
routes, which are untouched.

```bash
LENS_GRAPHQL=1 node packages/api/dist/bin.js
curl -s localhost:8080/graphql -H 'content-type: application/json' -d '{
  "query": "query($id: String!) { contract(id: $id) { eventCount events(limit: 3) { total events { id ledger topics { type value } } } } }",
  "variables": { "id": "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC" }
}'
```

The schema covers events, contracts and topics: `events(...)`, `event(id)`,
`contracts(limit)`, `contractsConnection(first, after)`, `contract(id)` and
`topics(contractId, limit)`. `events`
takes the same filters as the REST routes (`topics`, `fromLedger`, `toLedger`,
`fromTime`, `toTime`, `txHash`, `address`, `search`, `successfulOnly`, `limit`,
`topicTypes`, `addressPosition`,
`cursor`, `order`) and validates them with the same code. `Event.contract`
joins an event to its contract summary; `Contract.events` and `Contract.topics`
go the other way. Mutations and introspection are rejected.

**Relay connections.** Event pages (`Query.events`, `Contract.events`) and
`contractsConnection` follow the Relay connection spec: `edges { cursor node }`,
`nodes`, `pageInfo { hasNextPage hasPreviousPage startCursor endCursor }` and
`totalCount`, paged with `first`/`after` (forward) or `last`/`before`
(backward). The older `events`/`nextCursor`/`total` fields stay, so existing
queries keep working.

**Subscriptions.** `subscription { events(contractId: "C…") { id ledger } }`
sent with `Accept: text/event-stream` streams one GraphQL result per newly
indexed matching event over Server-Sent Events (the GraphQL-over-SSE
"distinct connections" protocol that `graphql-sse` clients speak). It shares
the live broadcast behind `GET /events/stream`.

**Unbounded queries are refused before the store is touched.** Every document is
analysed first and rejected with `400` if it is deeper than `maxDepth`
(`LENS_GRAPHQL_MAX_DEPTH`, default 8) or its estimated cost exceeds
`maxComplexity` (`LENS_GRAPHQL_MAX_COMPLEXITY`, default 5000). Cost counts every
field once and multiplies list fields by the number of items they can return, so
nested pagination is what gets expensive: `contracts(limit: 100) { events(limit: 100) { events { id } } }`
is far over the default, while one page of 50 events with a few fields is not.
Documents longer than `maxQueryLength` (`LENS_GRAPHQL_MAX_QUERY_LENGTH`, default
10 000 characters) are refused too. A limit error also reports the limit, the
measured value and the setting to change in `extensions` (for example
`{ "code": "QUERY_TOO_DEEP", "maxDepth": 8, "depth": 9, "setting": "LENS_GRAPHQL_MAX_DEPTH" }`).
Error codes appear in `errors[].extensions.code`: `QUERY_TOO_DEEP`, `QUERY_TOO_COMPLEX`,
`QUERY_TOO_LARGE`, `GRAPHQL_PARSE_FAILED`, `GRAPHQL_VALIDATION_FAILED`,
`BAD_USER_INPUT`.

The implementation is a small hand-written parser and executor rather than
`graphql-js`, to keep the API free of new runtime dependencies. The full schema,
the cost model, pagination and subscription examples are in
[docs/graphql.md](../../docs/graphql.md).

## Webhook subscriptions (optional)

Disabled by default: the `/webhooks` routes answer `404` until you start the API
with `LENS_WEBHOOKS=1`. Enabling them makes the server send HTTP requests to
URLs that clients choose, so set `LENS_WEBHOOKS_TOKEN` too if the API is reachable
by anyone you do not trust — every `/webhooks` route then requires
`Authorization: Bearer <token>`.

```bash
curl -s localhost:8080/webhooks -H 'content-type: application/json' -d '{
  "url": "https://example.org/hooks/lens",
  "filter": { "contractId": "CDLZ…", "topics": ["transfer"] }
}'
```

The response includes a `secret`, shown only once. `filter` takes `contractId`,
`topics` (a prefix; `null` is a wildcard) and `address`, with the same meaning as
on the event routes. A new subscription receives events indexed **after** it was
registered, in order.

Each matching event is POSTed as `{ "deliveryId", "subscriptionId", "event" }` with:

| Header | Meaning |
|---|---|
| `X-Lens-Timestamp` | When this attempt was sent, in unix seconds. Signed: it is the `t` in `X-Lens-Signature`. |
| `X-Lens-Signature` | `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`, keyed with the secret. Reject a `t` more than 300 s from your clock to stop replays. `verifyWebhookSignature` (exported) implements the check; see [docs/webhooks.md](../../docs/webhooks.md) for receiver examples. |
| `X-Lens-Delivery` | Stable across retries of one delivery — de-duplicate on it. |
| `X-Lens-Event-Id` | The event id. |
| `X-Lens-Attempt` | 1-based attempt number. |

**Retries and dead letters.** A network error, timeout, `5xx`, `408` or `429` is
retried with exponential backoff (1 s, 2 s, 4 s … capped at 5 minutes, at most 5
attempts). Any other non-2xx answer, including redirects (never followed), is
final. After that the event is recorded as a dead letter —
`GET /webhooks/{id}/dead-letters` — and delivery continues with the next event,
so one dead receiver stalls only its own subscription.

**It cannot be used to flood a third party:**

- Targets must be public `http`/`https` hosts: no credentials in the URL, and no
  loopback, private, link-local, CGNAT, multicast or reserved addresses. The name
  is resolved and checked at registration *and* again on the connection that is
  actually made, which defeats DNS rebinding.
- Deliveries are rate limited per webhook (60 attempts/minute) and per target
  host across all webhooks (120/minute), and retries count against both. A
  backlog is metered out, never sent in a burst.
- At most 100 webhooks in total and 5 per host.

`LENS_WEBHOOKS_ALLOW_PRIVATE=1` lifts the private-network restriction for local
development only.

Webhooks and dead letters are held in memory: they are lost when the API
restarts, and clients re-register. The dispatcher polls the store, because the
indexer is a separate process.

## Cookbook

The [API cookbook](../../docs/api-cookbook.md) answers the questions clients
actually ask — latest transfers for a token, everything an address did, one
transaction's events, paging through a ledger range, and an incremental sync —
with copy-paste `curl | jq` recipes that run as written against `lens seed`
data. Start there before reading the spec.

## OpenAPI

[`openapi.json`](./openapi.json) is the committed spec and the source of truth;
the server reads that same file to serve `/openapi.json`, so the two cannot
drift. Generate a client with any OpenAPI 3.1 generator:

```bash
npx @openapitools/openapi-generator-cli generate \
  -i packages/api/openapi.json -g typescript-fetch -o ./generated-client
```

It is authored as JSON rather than YAML so that serving it needs no YAML parser
— a dependency the API would otherwise carry for one route.

A test asserts every implemented route appears in the spec, so adding a route
without documenting it fails CI.

## Things worth knowing before you build a client

**Decoded integers are strings.** `{"type":"i128","value":"4300000000"}`.
Soroban i128/u128 amounts exceed `Number.MAX_SAFE_INTEGER`, so a JSON number
would quietly lose precision on large transfers. Decoded `bytes` are hex
strings. Use `BigInt(event.value.value)` for arithmetic.

**Pagination is keyset.** Pass `nextCursor` back as `cursor`. `nextCursor` is
`null` on the last page — that is the termination condition, not an empty
`events` array. To page back, pass `prevCursor` as `cursor` with
`direction=backward`: paging forward and then back returns the original page
exactly. `prevCursor` is `null` on the first page. Offset pagination would skip or repeat rows while the indexer
writes behind you; this does not.

**Polling is cheap: `ETag` and `If-None-Match`.** `/events` and
`/contracts/{id}/events` send a weak `ETag` derived from the newest indexed
event id and the request's filter. Send it back as `If-None-Match` and an
unchanged poll is a `304` with no body, without running the query. These
responses are `Cache-Control: no-cache` (store, but revalidate), so a browser
sends the validator on its own. The tag tracks new events: pruning or
re-decoding rows without indexing anything new does not change it.

**Which routes are cacheable.** `GET /events/{id}` and `/openapi.json` send
`Cache-Control: public, max-age=60` (an event never changes short of a
redecode; the spec changes only with a deploy). `/events` and
`/contracts/{id}/events` are `no-cache` (ETag revalidation, above); every other
route, including `/status` and `/health`, is `no-store`. Browsers can read
`X-Request-Id` and `Retry-After` cross-origin. Responses are compressed with
`br`, `gzip` or `deflate` above 1 KB. `soroban-lens-api` opens the database
read-only, so it needs an already-migrated file (otherwise 503).

**Or don't poll: `GET /events/stream`.** A Server-Sent Events stream that takes
the same filters as `/events` (and `contractId`) and writes each newly indexed
event as it appears. Every message's `id` is the event id, so a dropped
connection resumes with `Last-Event-ID` (a browser `EventSource` does this by
itself; `?lastEventId=` is there for clients that cannot set headers) rather
than re-reading. With no `Last-Event-ID` the stream starts at the present.
The indexer is a separate process, so the API looks for new rows once per
second (not per stream) and keeps one id per stream, which is what keeps
memory flat across many streams. At most 1000 streams are open at once; more
get `503`.

**Topic filters are a positional prefix**, and `*` is a wildcard:
`?topic=transfer` matches any event whose first topic is `transfer`;
`?topic=*&topic=order` matches any event whose *second* topic is `order`.
At most four, because only four positions are indexed — but events can carry
more than four topics, so a prefix filter may need client-side narrowing to
become an exact match.

**Topic filters can be typed.** A topic filter compares the rendered value, so
the symbol `transfer` and the string `"transfer"` both match `?topic=transfer`,
as do the u32 `5` and the string `"5"` for `?topic=5`. `?topicType=` runs
parallel to `?topic=` and pins a position's ScVal type:
`?topic=transfer&topicType=symbol` excludes the string. `*` leaves a position
untyped, and a request without `topicType` behaves exactly as before.

**Address filters can be positional.** `?address=G…` matches the address
anywhere in an event. Add `?addressPosition=topic1` (or `topic2`, …, or `value`)
to ask where: for a SAC transfer, `topic1` is "transfers from" and `topic2` is
"transfers to".

**Readable on request, compact by default.** JSON bodies are compact; add
`?pretty=1` (or `pretty=true`) to any route to get them indented for a browser
or curl. Errors honour it too, and any other value is a `400` (#448):

```bash
curl 'http://localhost:8080/stats?pretty=1'
```

**Pagination links.** Paginated responses (`/events`, `/contracts/{id}/events`,
`/contracts`) send an RFC 8288 `Link` header next to the body's cursors (#447):
`<…&cursor=…>; rel="next"` when `nextCursor` is set, and `rel="prev"`
(`direction=backward`) when `prevCursor` is set. Targets are the request's own
URL with only the cursor changed, so filters carry over. `Link` is listed in
`Access-Control-Expose-Headers`, so browser code can read it.

**Every status is documented.** `openapi.json` lists each error a route can
return (`400`, `401`, `404`, `405`, `413`, `429`, `500`, `503`) as JSON or
`application/problem+json`. Every success response has a real example
generated from the fixture (`node packages/api/scripts/openapi-examples.mjs`).
The test suite fails if a route returns a status the spec doesn't list, or if
an example stops matching its schema (#445, #446).

**Bad parameters are rejected, not clamped.** `?limit=5000` is a `400` naming
the offending parameter, not a silently truncated page. Errors are always
`{"error":{"code","message","parameter?"}}`.

**Open by default, lockable when it is reachable.** Out of the box there is no
auth, no rate limit and `Access-Control-Allow-Origin: *`, which suits localhost.
Set `LENS_API_KEYS` to require a key (`X-API-Key` or `Authorization: Bearer`)
and `LENS_RATE_LIMIT_RPS` to cap each client IP with a token bucket; over the
limit is `429` with `Retry-After`. Both are off unless set, and an unconfigured
instance behaves exactly as before. `/health`, `/openapi.json` and `/docs` are
never gated, so probes and the spec keep working. Set `LENS_CORS_ORIGIN` to
tighten CORS. See the table below.

## API keys stored hashed

Keys can live in the database instead of the environment (#453). The table
keeps a random per-key salt, the SHA-256 of salt and key, and the key's first
12 characters (its prefix) for telling keys apart. Someone who reads the
database learns names, scopes and prefixes, nothing that authenticates.

```bash
lens keys create dashboard --scope read   # prints lens_9fK2…, once; store it now
lens keys list                            # name, prefix, scope, created/revoked; never the key
lens keys revoke dashboard                # by name or prefix
```

The API reads the table read-only at startup and every 30 s, so a key created
or revoked with `lens keys` takes effect without a restart. A lookup reads one
prefix bucket (in memory, and `idx_api_keys_prefix` in the table), so it
hashes one candidate rather than every key, however many keys there are.
Generated keys carry 192 random bits, which is why a fast salted hash is
enough and no slow password hash is needed on each request.

**Migrating plain-text keys.** Schema v14 adds the table (the indexer, or
`lens doctor --fix`, applies it). Then, with the current `LENS_API_KEYS` in the
environment:

```bash
lens keys import      # stores every LENS_API_KEYS entry hashed; safe to re-run
```

and remove `LENS_API_KEYS` from the API's environment. Clients keep their keys.
`LENS_API_KEYS` keeps working alongside stored keys for as long as you need it.

## Admin routes: scope and allowlist

Webhook management (`/webhooks…`) and anything under `/admin/` are admin
routes. When keys are configured they need an `admin`-scoped key; a `read` key
gets `403` (legacy bare keys are `admin`, so they keep working).

`LENS_ADMIN_ALLOWLIST` (#454) also limits them by network: a comma-separated
list of addresses, CIDRs, or the aliases `loopback`, `private` (RFC 1918 and
`fc00::/7`) and `linklocal`.

```bash
LENS_ADMIN_ALLOWLIST=loopback,10.20.0.0/16
```

A client outside it gets `403 forbidden` before its key is looked at, and the
refusal is logged with the address. Data routes are unaffected. Behind a
reverse proxy the check uses the client address resolved through
`LENS_TRUSTED_PROXIES`, so set that too, or every request appears to come from
the proxy.

## Client address behind a proxy

`LENS_TRUSTED_PROXIES` (#455) lists the proxies allowed to report the client's
address, in the same format. `X-Forwarded-For` is read only when the direct peer
is one of them. The chain is then read right to left, past every trusted hop,
and the first address that is not a trusted proxy is the client. A client that
sends its own `X-Forwarded-For` only adds entries to the left, which are never
reached. That address keys the rate limiter and the admin allowlist.

`LENS_TRUST_PROXY=1` (trust the header from anyone, take its leftmost entry) still
works for compatibility, but it lets any direct client choose its address.
`LENS_TRUSTED_PROXIES` takes precedence when both are set. Deployment examples
are in [deploy/README.md](../../deploy/README.md#behind-a-reverse-proxy).

## Tracing (OpenTelemetry)

Optional, and off by default (#456). It turns on with the standard variables:
`OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`), or
`OTEL_TRACES_EXPORTER=otlp`; `OTEL_SDK_DISABLED=true` keeps it off. Every other
`OTEL_*` variable (service name, sampler, headers, protocol) works as the
OpenTelemetry docs describe. Metrics and logs exporters default to `none`,
because the API already serves Prometheus metrics.

The packages are optional peer dependencies, installed only where you trace:

```bash
npm install @opentelemetry/api @opentelemetry/sdk-node
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 soroban-lens-api
```

Each request is a `SERVER` span named by route (`GET /contracts/{id}/events`)
that continues an incoming `traceparent`. Each store call inside it is a
child span `store.<method>`, which shows whether a slow request is the query or
the handler. When tracing is off, none of this code is loaded and the store
isn't wrapped, so it costs nothing. If tracing is configured but the packages
are missing, the API refuses to start and says what to install.

`docker-compose.tracing.yml` runs the stack with Jaeger:

```bash
docker compose -f docker-compose.yml -f docker-compose.tracing.yml up --build
# UI: http://localhost:16686, service soroban-lens-api
```

## API keys, expiry and the admin routes

Each `LENS_API_KEYS` entry is one of:

| Entry | Meaning |
|---|---|
| `key` | Legacy form: an `admin` key named `legacy` that never expires. |
| `name:key:scope` | A named key with scope `read` or `admin`. |
| `name:key:scope:expiry` | The same, but the key stops working at `expiry`: a date (`2027-01-31`, midnight UTC) or an ISO-8601 time (`2027-01-31T12:00:00Z`). |

```bash
LENS_API_KEYS='ops:7f3c…:admin,dashboard:91ab…:read:2027-03-31,partner:c2d0…:read:2027-01-15T09:00:00Z'
```

**Expiry (#452).** An expired key is refused with `401` and a message that names
it and says when it expired, e.g. *The API key "partner" expired at
2027-01-15T09:00:00.000Z.* At startup the API logs a warning for every key that
has expired or expires within `LENS_API_KEY_EXPIRY_WARNING_DAYS` (default 14).
An expiry it cannot read stops startup, so a typo never turns into a key that
never expires.

**Admin routes.** These need an `admin`-scoped key, give `403` for a `read`
key, and do not exist (`404`) when `LENS_API_KEYS` is unset:

| Route | What it returns |
|---|---|
| `GET /admin/keys` | Every key's `name`, `scope`, `expiresAt`, `expired`, `expiringSoon` and `expiresInSeconds`, soonest expiry first. Never the key. `?expiringWithinDays=30` lists only keys about to expire. |
| `GET /admin/audit-log` | The audit log, newest first: `{ entries, nextCursor }`. Page with `?before=<nextCursor>`, filter with `?action=webhook.delete`, size with `?limit=` (1–500, default 50). |

**Audit log (#451).** Every admin action is recorded with the acting key's name
(never the key), the action, its target and the time, plus the request's
`X-Request-Id`. Today the actions are `webhook.create` and `webhook.delete`.
A webhook call authorised only by `LENS_WEBHOOKS_TOKEN` is recorded as
`webhooks-token`. Entries are stored in the `admin_audit_log` table of the
same database (schema v13; the indexer or `lens migrate` applies it). The API
still opens the event tables read-only: the audit log has its own narrow
connection that only appends to and reads that one table. On a database not yet
migrated to v13 the API logs a warning and keeps the entries in memory until
it restarts.

## Request body size

`POST` routes (`/webhooks`, `/graphql`) accept bodies up to `LENS_MAX_BODY_BYTES`,
which defaults to **102400 bytes (100 KiB)**. Anything larger gets `413` with
`code: "payload_too_large"` (#450). A `Content-Length` over the limit is refused
before the body is read. A chunked body is counted as it arrives and refused as
soon as it passes the limit, so an oversized upload is never buffered whole.

## Why plain `node:http`

Read-only GET routes and a regex table. A dependency-light stack is a stated
goal, and the key check, token bucket and event stream are each small enough
(see `auth.ts`, `rate-limit.ts`, `stream.ts`) not to need a framework.

## Configuration

| Flag | Env | Default |
|---|---|---|
| `--db`, `-d` | `LENS_DB_PATH` | `./data/lens.db` |
| `--port`, `-p` | `LENS_API_PORT` | `8080` |
| `--host` | `LENS_API_HOST` | `0.0.0.0` |
| `--cors` | `LENS_CORS_ORIGIN` | `*` |
| | `LENS_RATE_LIMIT_RPS` | off. Requests per second allowed per client IP. |
| | `LENS_RATE_LIMIT_BURST` | `ceil(LENS_RATE_LIMIT_RPS)`. Bucket size: requests allowed back to back. |
| | `LENS_API_KEYS` | off. Comma-separated keys (`key`, `name:key:scope` or `name:key:scope:expiry`); when set, data routes require one. |
| | `LENS_API_KEY_EXPIRY_WARNING_DAYS` | `14`. Keys expiring within this many days are logged at startup and flagged `expiringSoon`. |
| | `LENS_MAX_BODY_BYTES` | `102400` (100 KiB). Largest `POST` body; larger gets `413`. |
| | `LENS_NDJSON_MAX_ROWS` | `1000000`. Most events one `application/x-ndjson` response carries. |
| | `LENS_TRUST_PROXY` | off. `1` trusts `X-Forwarded-For` from any peer; prefer `LENS_TRUSTED_PROXIES`. |
| | `LENS_TRUSTED_PROXIES` | off. Proxies (IPs, CIDRs, `loopback`/`private`/`linklocal`) whose `X-Forwarded-For` is read. |
| | `LENS_ADMIN_ALLOWLIST` | off. Networks allowed to reach `/webhooks` and `/admin/*`; others get `403`. |
| | `OTEL_EXPORTER_OTLP_ENDPOINT` | off. Turns on OpenTelemetry tracing; see above. |
| `--shutdown-timeout` | `LENS_SHUTDOWN_TIMEOUT_MS` | `10000` |
| | `LENS_HEADERS_TIMEOUT_MS` | `15000`. Time a client has to send the request headers. |
| | `LENS_REQUEST_TIMEOUT_MS` | `60000`. Time a client has to send the whole request. Must be at least the headers timeout. |
| | `LENS_KEEP_ALIVE_TIMEOUT_MS` | `65000`. Idle keep-alive lifetime. |
| | `LENS_CONTRACT_LABELS` | off. Path to a JSON file of labels, see below. |
| `--metrics-port` | `LENS_API_METRICS_PORT` | off. Serve Prometheus request metrics at `/metrics` on this separate port. |
| `--metrics-host` | `LENS_API_METRICS_HOST` | `127.0.0.1` |
| | `LENS_SLOW_REQUEST_MS` | `1000`. Requests slower than this are logged at `warn` (`slow_request`) with route, query and request id. `0` turns it off. |
| | `LENS_QUERY_TIMEOUT_MS` | off. A request whose query runs longer gets `504`, see below. |
| | `LENS_SUNSET_DATE` | off. Date the unversioned routes go away, sent as `Sunset`. |
| | `LENS_READ_POOL_SIZE` | `2`. Worker threads serving store reads; `0` serves them on the request thread. |

### Read pool

`node:sqlite` is synchronous, so a store read runs to completion on the thread
that called it. Served on the request thread, one `?search=` matching most of
the table blocks every other in-flight request and `/health` with it — and
`/health` is itself two `COUNT(*)`-shaped aggregates, so it is not cheap enough
to ride out a stall.

The API therefore serves reads from two worker threads by default, each with its
own read-only connection (#159, [ADR-009](../../docs/adr/009-pooled-reads.md)).
It is the same `EventStore` either way; nothing about the HTTP surface changes.
`LENS_READ_POOL_SIZE=0` restores the old single-threaded path exactly, at the
cost of the stall. Raising it past 2 buys more concurrent slow queries, not
faster ones — each worker still serves one query at a time.

Two costs worth knowing. Startup gains roughly a second per worker, almost all
of it the Stellar SDK loading in the new thread. And each pooled call pays a
message round trip of about 0.1ms, so an idle API answers marginally slower
pooled than not; `getLatestEventId`, which the `ETag` on every conditional
request depends on, is left on the request thread for that reason.

### Request metrics

With a metrics port set, `/metrics` on that port (never the API port) serves
`lens_api_requests_total` and the `lens_api_request_duration_seconds`
histogram, in the same plain-text Prometheus format as the indexer's. Labels
are the matched route's pattern (`/contracts/{id}/events`, never the raw path),
the method and the status class (`2xx`…`5xx`). A path no route matches counts
under `route="unmatched"`, so unknown URLs cannot grow the series set.

On `SIGINT`/`SIGTERM` the API stops accepting connections, lets in-flight
requests finish (telling keep-alive clients to reconnect via `Connection: close`),
and only then closes the database. Requests still running after the shutdown
timeout are dropped.

### Server timeouts

Node's defaults leave slow-header clients unbounded and close idle keep-alive
connections after 5 seconds, which behind a load balancer shows up as
intermittent 502s (the proxy reuses a connection the API just closed). Behind a
proxy, set `LENS_KEEP_ALIVE_TIMEOUT_MS` **higher than the proxy's idle timeout**
(AWS ALB defaults to 60s, so the default of 65s suits it; nginx `keepalive_timeout`
defaults to 75s, so use `80000`). Keep `LENS_HEADERS_TIMEOUT_MS` no larger than
`LENS_REQUEST_TIMEOUT_MS`.

### Slow requests

Any request that takes longer than `LENS_SLOW_REQUEST_MS` (default 1000) is
logged at `warn` as `slow_request`, with `route` (the route pattern, not the
raw path), `query` (the query string), `status`, `durationMs`, `thresholdMs` and
the `requestId` that is also in the `X-Request-Id` header. `0` turns it off. The
live `/events/stream` is never reported.

### Query timeouts

A query cancelled for running too long is `504` with code `query_timeout`, not a
generic `500`. The message — and, with `Accept: application/problem+json`, the
`detail` — suggests narrowing the filter (a `contractId`, a topic, a smaller
ledger or time range) or lowering `limit`. A store that cancels its own queries,
such as Postgres `statement_timeout`, gets this automatically. `LENS_QUERY_TIMEOUT_MS`
adds an API-side limit on top: the response is a `504` once it passes, though a
SQLite read already running cannot be interrupted and finishes in the background.

### Deprecated unversioned routes

Every route is served under `/v1`, and the unversioned paths are on their way out.
A response from an unversioned path carries `Deprecation: true` and
`Link: </v1/...>; rel="successor-version"` pointing at the same request under `/v1`.
Set `LENS_SUNSET_DATE` (for example `2027-06-30`) and it also carries `Sunset`, that date
as an HTTP-date. Requests under `/v1` carry none of these.

### Contract labels

`LENS_CONTRACT_LABELS` points at a JSON object mapping contract id to a label:

```json
{ "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC": "USDC SAC" }
```

The label appears as `label` on `/contracts` and `/contracts/{id}/stats`. A
missing file means no labels; a file with invalid JSON or an invalid contract id
stops the API at startup.

A label can also stand in for a contract id: `/contracts/USDC%20SAC/events`,
`/events?contractId=USDC%20SAC` and `/events?contractIds=USDC%20SAC,CABC…` all
resolve it on the server, on every route that takes a contract id. A real
contract id always wins over a label that looks like one, an exact label match
wins over a case-insensitive one, and a label that is not configured is the usual
`400 invalid_parameter`. If two contracts share a label the request fails with
`409 ambiguous_label` and the message lists the matching ids, so the client can
pick one.

### Response headers

Every response carries `X-Content-Type-Options: nosniff` and
`Referrer-Policy: no-referrer`. `/docs` also sends a `Content-Security-Policy`
limited to what the Redoc page loads.

### Raw XDR only: `?decode=false`

A client that decodes XDR itself can ask for the events without the decoded
payload. `?decode=false` leaves out `topics`, `value`, `typed` and `decodeError`
and keeps `topicsXdr`, `valueXdr` and the event's metadata. It applies to
`/events`, `/events/{id}`, `/contracts/{id}/events`, `?ids=` lookups and NDJSON,
combines with `?fields=`, and skips the contract-spec lookup entirely. The
default is `true`.

### ScVal types: `?types=1`

Decoded JSON loses whether a value was a symbol or a string, or a `u32` or an
`i128`. `?types=1` (or `true`) adds `topicsScVal` and `valueScVal` to each event:
the same values as a tree where every node is `{ "type": "symbol", "value": … }`.
A `vec` holds a list of nodes and a `map` a list of `{ "key", "value" }` node
pairs, so types survive at any depth, map keys included. Integers wider than 53
bits stay decimal strings and bytes stay hex, as in `value`. An undecodable value
comes back as `{ "type": "undecodable", "value": "<base64>" }`. It cannot be
combined with `decode=false`.

### Filtering events

`GET /events` accepts `type=contract|system` and `contractIds=` (comma-separated,
at most 100). `contractId` and `contractIds` cannot be combined.

On `SIGINT`/`SIGTERM` the API stops accepting connections, lets in-flight
requests finish (telling keep-alive clients to reconnect via `Connection: close`),
and only then closes the database. Requests still running after the shutdown
timeout are dropped.

## Tests

```bash
npm test -w @soroban-lens/api
```

21 tests. They boot a real HTTP server on an ephemeral port against an in-memory
store seeded from `fixtures/testnet-events.json`, so the suite exercises real
routing, status codes and JSON — no network, no mocked request objects.
