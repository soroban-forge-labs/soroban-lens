# GraphQL

`/graphql` is an optional, read-only GraphQL endpoint over the same store as the
REST routes. It is **off by default**: start the API with `LENS_GRAPHQL=1`.

| Setting | Default | Meaning |
|---|---|---|
| `LENS_GRAPHQL` | off | `1` serves `/graphql`; otherwise it answers `404`. |
| `LENS_GRAPHQL_MAX_DEPTH` | `8` | Deepest selection nesting. Top-level fields are depth 1. |
| `LENS_GRAPHQL_MAX_COMPLEXITY` | `5000` | Highest estimated cost (see below). |
| `LENS_GRAPHQL_MAX_QUERY_LENGTH` | `10000` | Longest query document, in characters. |

Queries go as `GET /graphql?query=…&variables=…` or as `POST /graphql` with a
JSON body `{ "query", "variables", "operationName" }`. Subscriptions go to the
same URL with `Accept: text/event-stream` (see [Subscriptions](#subscriptions)).

## Schema

```graphql
type Query {
  events(contractId: String, first: Int, after: String, last: Int, before: String, …filters): EventPage!
  event(id: String!): Event
  contracts(limit: Int): [Contract!]!
  contractsConnection(first: Int, after: String): ContractConnection!
  contract(id: String!): Contract
  topics(contractId: String!, limit: Int): [Topic!]!
}

type Subscription {
  # Each newly indexed event matching the filters.
  events(contractId: String, …filters): Event!
}

# A page of events, both as a Relay connection and in the original shape.
type EventPage {
  edges: [EventEdge!]!
  nodes: [Event!]!
  pageInfo: PageInfo!
  totalCount: Int!
  # Original fields, kept for existing clients:
  events: [Event!]!
  nextCursor: String
  prevCursor: String
  total: Int!
}

type EventEdge { cursor: String! node: Event! }

type ContractConnection {
  edges: [ContractEdge!]!
  nodes: [Contract!]!
  pageInfo: PageInfo!
}

type ContractEdge { cursor: String! node: Contract! }

type PageInfo {
  hasNextPage: Boolean!
  hasPreviousPage: Boolean!
  startCursor: String
  endCursor: String
}

type Event {
  id: String!  contractId: String!  type: String!
  ledger: Int!  ledgerClosedAt: String!  txHash: String!
  transactionIndex: Int!  operationIndex: Int!  inSuccessfulContractCall: Boolean!
  topics: [DecodedValue!]!  value: DecodedValue!  decodeError: String  indexedAt: String!
  contract: Contract
}

type Contract {
  contractId: String!  eventCount: Int!  firstLedger: Int!  lastLedger: Int!  lastSeenAt: String!
  topics(limit: Int): [Topic!]!
  events(first: Int, after: String, last: Int, before: String, …filters): EventPage!
}

type DecodedValue { type: String! value: JSON }
type Topic { topic: String! count: Int! }
```

`…filters` are the REST event filters, validated by the same code: `topics`,
`topicTypes`, `fromLedger`, `toLedger`, `fromTime`, `toTime`, `txHash`,
`typedField` (with `typedValue`/`typedGt`/`typedGte`/`typedLt`/`typedLte`),
`address`, `addressPosition`, `search`, `successfulOnly`. Event lists also take
`order` (`asc`/`desc`, default `desc`) and the older `limit`/`cursor`.

## Pagination (Relay connections)

Event lists and `contractsConnection` follow the
[Relay cursor connection spec](https://relay.dev/graphql/connections.htm):

- `first: n, after: cursor` gives the `n` items after `cursor`, in `order`.
- `last: n, before: cursor` gives the `n` items before `cursor`, still listed in
  `order`. `last` without `before` gives the final page.
- Every edge has its own `cursor`. Passing any edge's cursor as `after`
  continues right after that edge. For events, the cursor is the event id. For
  contracts, it is an opaque token that also pins the walk to a ledger
  snapshot, so contracts do not shift between pages while new events arrive.
- `pageInfo.endCursor` is the cursor of the last edge. Keep paging while
  `hasNextPage` is true.
- `first`/`last` are bounded like `limit` (1–1000, default 50). Contracts page
  forward only.

Some combinations have no single meaning and are rejected as `BAD_USER_INPUT`:
`first` + `last`, `after` + `before`, `first` + `before`, `last` + `after`, and
mixing `first`/`last` with `limit`, or `after`/`before` with `cursor`.

```graphql
query Page($after: String) {
  events(contractId: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC", first: 20, after: $after) {
    totalCount
    edges { cursor node { id ledger topics { type value } } }
    pageInfo { hasNextPage endCursor }
  }
}
```

## Subscriptions

Live updates use **Server-Sent Events**: the GraphQL-over-SSE protocol in
"distinct connections" mode, which [`graphql-sse`](https://github.com/enisdenjo/graphql-sse)
and other clients implement. Send the operation to `/graphql` (GET or POST) with
`Accept: text/event-stream`:

```bash
curl -N localhost:8080/graphql \
  -H 'accept: text/event-stream' -H 'content-type: application/json' \
  -d '{"query":"subscription { events(contractId: \"CDLZ…\") { id ledger value { type value } } }"}'
```

```text
event: next
id: 0004695330-0000000001
data: {"data":{"events":{"id":"0004695330-0000000001","ledger":4695330,"value":{…}}}}

event: next
id: …
```

- One `next` message per newly indexed event that matches the filters, in
  order. It starts at the present: events already indexed are not replayed.
- Each message carries `id:` with the event id. A client that reconnects with
  `Last-Event-ID` (as `EventSource` does) gets what it missed.
- When the server shuts down, open subscriptions get `event: complete`.
- A subscription selects exactly one root field (`events`). It takes the event
  filters but not paging arguments.
- Validation and the depth/cost limits apply as for queries. A rejected
  document is answered with a plain JSON `400` before any stream opens.
- A query sent with `Accept: text/event-stream` answers with one `next` and
  a `complete`.
- Subscriptions share the live broadcast behind `GET /events/stream`: one poll
  of the store serves every open stream, and they count against the same
  `maxStreams` cap (`503` when it is full).

With `graphql-sse`:

```js
import { createClient } from 'graphql-sse';

const client = createClient({ url: 'http://localhost:8080/graphql', singleConnection: false });
for await (const result of client.iterate({ query: 'subscription { events { id ledger } }' })) {
  console.log(result.data.events);
}
```

A subscription sent without `Accept: text/event-stream` is rejected with a
`400` that says so. WebSocket transport (`graphql-ws`) is not offered. SSE
passes through ordinary HTTP proxies and reuses the existing stream machinery.

## Depth and cost limits

Every document is analysed **before** anything touches the store and refused
with HTTP `400` if it is too deep, too costly or too long.

**Depth** is the selection nesting: in `{ events { edges { node { id } } } }`,
`events` is 1, `edges` 2, `node` 3 and `id` 4.

**Cost** is an estimate of the work a query can cause:

- a scalar field costs 1;
- an object field costs 1 plus its children;
- a list field costs 1 plus its children **times the number of items it can
  return**. That is its `first`/`last`/`limit` (default 50), or, for the
  `edges`/`nodes`/`events` of a page, the size of that page. An event's
  `topics` count as 8.

So nested pagination adds up fast:
`contracts(limit: 100) { events(limit: 100) { events { id } } }` costs about
20 000, far over the default 5000, while one page of 50 events with a few fields
costs a few hundred.

A rejected query says what was measured and which setting to change:

```json
{
  "errors": [{
    "message": "Query depth is at least 9, above the maximum of 8 (LENS_GRAPHQL_MAX_DEPTH). Nest fewer selections.",
    "extensions": { "code": "QUERY_TOO_DEEP", "maxDepth": 8, "depth": 9, "setting": "LENS_GRAPHQL_MAX_DEPTH" }
  }]
}
```

| `extensions.code` | Extra `extensions` |
|---|---|
| `QUERY_TOO_DEEP` | `maxDepth`, `depth`, `setting` |
| `QUERY_TOO_COMPLEX` | `maxComplexity`, `cost` (a lower bound: analysis stops at the limit), `setting` |
| `QUERY_TOO_LARGE` | `maxQueryLength`, `length`, `setting` |

Other codes: `GRAPHQL_PARSE_FAILED`, `GRAPHQL_VALIDATION_FAILED` and
`BAD_USER_INPUT` (`400`, or a field error inside a `200`), and `INTERNAL_ERROR`.
