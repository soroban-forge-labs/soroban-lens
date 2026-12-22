# Typed events

soroban-lens decodes every event generically: each topic and the data value
become `{ type, value }` pairs — a `symbol`, an `address`, an `i128`, a `map`.
That works for any contract and needs nothing from it.

When a contract publishes a spec, the same event can also be read the way its
author wrote it:

```jsonc
"typed": {
  "name": "transfer",
  "source": "stellar-asset",
  "fields": [
    { "name": "from",          "type": "Address", "location": "topic", "value": "GBYR…JQHHT" },
    { "name": "to",            "type": "Address", "location": "topic", "value": "GDVF…5GSA" },
    { "name": "sep0011_asset", "type": "String",  "location": "topic", "value": "native" },
    { "name": "amount",        "type": "i128",    "location": "data",  "value": "11000000" }
  ]
}
```

## Where specs come from

| Contract | Spec source | What you get |
|---|---|---|
| Wasm built with soroban-sdk **23+** using `#[contractevent]` | SEP-48 event entries in the Wasm's `contractspecv0` section | Full typed view |
| Wasm built with an older SDK | A spec exists, but declares no events | Generic view only — `lens spec` says so |
| Stellar Asset Contract | Built in to soroban-lens (CAP-46-6, CAP-67) | `transfer`, `approve`, `mint`, `burn`, `clawback`, `set_admin`, `set_authorized`, `fee` |
| Not on this network / archived | Nothing to read | Generic view; `lens spec import` takes a local `.wasm` |

`lens index` looks each contract up once — on startup for the configured ids,
and as new contract ids appear when indexing every contract. Lookups run one
at a time off the ingest loop, so they never slow indexing down, and a network
failure is retried on a later batch rather than recorded as "no spec".

A definite "no spec" is remembered and re-checked after six hours, because a
contract that does not exist yet can be deployed, and one can be upgraded.
After an upgrade you know about, `lens spec fetch -c <id>` refreshes it now.

## Contract upgrades

A contract upgraded to new Wasm can rename an event's fields, retype them or
drop the event. Reading an old event with the new spec would give it the wrong
names, or quietly no typed view at all, so specs are kept per Wasm version
([ADR-010](adr/010-spec-per-wasm-version.md)): each event is decoded with the
spec that was live at its ledger, and `typed.wasmHash` says which one that was.

```jsonc
"typed": {
  "name": "transfer",
  "source": "wasm",
  "wasmHash": "247438c22fdb5710b4232e4422bac01099b9c75eb04ba9465d13dc6e13725837",
  "fields": [ … ]
}
```

A refresh that finds a new Wasm hash starts a new version. The ledger it
starts at comes from, in order:

1. `--from-ledger <n>` on `lens spec import`, when you know it;
2. the `executable_update` system event the network emits on every upgrade,
   when the indexer stored it — it does unless `--type` / `LENS_EVENT_TYPE`
   limits it to contract events;
3. otherwise the ledger after the newest event already stored for the
   contract: everything indexed so far is taken to predate the upgrade.

The third is a guess, and refreshing soon after an upgrade keeps it close.
`lens spec versions -c <id>` shows the history, and importing a Wasm with
`--from-ledger` corrects it:

```bash
lens spec versions -c CB3I…ULC
lens spec import -c CB3I…ULC ./old-build.wasm --from-ledger 0
lens spec import -c CB3I…ULC ./new-build.wasm --from-ledger 51203117
```

A contract's first version covers everything before it too, so a contract
never upgraded decodes exactly as before. Databases from earlier releases
migrate in place: each stored spec becomes its contract's first version,
with no re-fetch.

## What it never does

- **Replace the generic decoding.** `topics` and `value` are always present.
- **Force a shape.** A contract may emit events its spec does not declare —
  the committed fixture has one. Those get no `typed` field rather than a
  wrong one.
- **Rewrite generic event rows.** The typed view is still computed when the API
  reads an event, from the raw XDR that is always kept. A spec fetched today
  also backfills the optional `typed_event_fields` side index for older events,
  each with the version live at its own ledger.

## Filtering typed fields

The store indexes named typed fields by event and field name. Equality compares
the exact rendered value. Integer bounds (`typedGt`, `typedGte`, `typedLt`,
`typedLte`) compare exact decimals across the whole i128/u128 range (#396, #397),
never floats or text order:

- Postgres stores them as `NUMERIC(39, 0)`.
- SQLite stores them as 40-character zero-padded sortable text: `1` + 39 digits
  for v >= 0, and `0` + the nine's complement of |v| for v < 0. String order is
  numeric order there.

Both backends index `(field_name, decimal_value, event_id)`. Bounds outside
[-2^127, 2^128 - 1] are rejected with a 400. Wider integers (i256/u256) whose
values do not fit in 39 digits stay available for exact equality only.

"Transfers over 1,000 USDC" (7 decimals) is:

```text
/events?contractId=<USDC>&typedField=amount&typedGt=10000000000
```

```text
/events?typedField=amount&typedGte=1000000&typedLt=5000000
/events?typedField=sep0011_asset&typedValue=native
```

The index is opt-in for SQLite and Postgres stores (`typedFieldIndex: true`).
Set `LENS_TYPED_FIELD_INDEX=true` on the indexer to enable it. When enabled,
events inserted after their spec are indexed immediately; saving a spec later
rebuilds the side index for that contract's existing events. The store
benchmark compares both insert paths:

```bash
npm run bench:typed-fields -w @soroban-lens/store
```

## Checking it

```bash
$ lens spec
CB3IUO2Y5NFH…POYDULC: Wasm 247438c22fdb… declares 10 event(s) — typed decoding on
CBSWA5P75NGV…I3ZBSYE: Wasm b8c6819aacb6… has a spec but declares no events (built before soroban-sdk 23?) — generic decoding only
CDLZFC3SYJYD…2HHGCYSC: Stellar Asset Contract — built-in spec (transfer, mint, burn, …)

$ curl -s localhost:8080/contracts/CB3IUO2Y5NFH7LDX5EOLA63WO7QSYJSOBMMZESLBC62DEPNQJPOYDULC/spec
{ "source": "wasm", "eventCount": 10, "events": ["PriceFetch", "RoundPublished", …] }
```

`lens seed` loads `fixtures/testnet-specs.json` alongside the event fixture —
the real specs of the fixture's 20 contracts, captured from testnet — so a
seeded instance shows typed events with no network at all.

## Sorting by a typed field and listing distinct values

With the typed field index on (`typedFieldIndex: true`):

- `queryEvents({ sortTypedField: 'amount' })` orders by that field as a 64-bit
  integer (the default; set `sortTypedAs: 'text'` to compare as text), with the
  event id breaking ties. Events that lack the field are left out. Page with the
  returned `nextCursor`, an opaque cursor holding the typed value and the event id,
  so ties never repeat or skip rows. `direction: 'backward'` is not supported here.
  The `(field_name, value, event_id)` indexes on `typed_event_fields` serve both the
  filter and the `ORDER BY`. `packages/store/test/sqlite-store.test.js` checks this
  with `EXPLAIN QUERY PLAN`.
- `listTypedFieldValues({ contractId, eventName, field, limit, cursor })` returns
  the most common values of one field for one contract and event name, with
  counts, for filter dropdowns. Pages hold at most 100 values (default 20), and
  you page with `nextCursor`.
