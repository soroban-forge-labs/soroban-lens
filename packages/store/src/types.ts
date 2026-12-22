/** JSON-safe value. Decoded payloads are always representable in plain JSON. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };

/**
 * Module 1's `RawEvent`, redeclared structurally.
 *
 * Module 2 does not import `@soroban-lens/ingest`: keeping the two packages
 * free of a build dependency is what lets Person A and Person B work in
 * parallel. The shape must stay identical — see CONTRIBUTING.md.
 */
export interface RawEventInput {
  id: string;
  type: 'contract' | 'system';
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  topic: string[];
  value: string;
  txHash: string;
  transactionIndex: number;
  operationIndex: number;
  inSuccessfulContractCall: boolean;
}

/**
 * A decoded `ScVal` that keeps its type at every level (#463). Scalars carry
 * their JSON-safe value; a `vec` carries a list of nodes; a `map` carries a
 * list of `{ key, value }` node pairs (never a plain object, so key types
 * survive too).
 */
export interface TypedScVal {
  /** ScVal arm, lower-cased: "symbol", "string", "u32", "i128", "vec", "map", ... */
  type: string;
  value: JsonValue | TypedScVal[] | { key: TypedScVal; value: TypedScVal }[];
}

/** One decoded XDR `ScVal`. */
export interface DecodedValue {
  /** ScVal arm, lower-cased: "symbol", "i128", "address", "map", "vec", "bytes", ... */
  type: string;
  /** JSON-safe rendering. BigInts become decimal strings, bytes become hex. */
  value: JsonValue;
}

/**
 * A stored, decoded event. This is the record the API serves and the UI renders.
 *
 * Raw XDR is kept alongside the decoding so that a decoder bug is always
 * recoverable: re-run the decode over `topicsXdr` / `valueXdr` without
 * re-indexing from the network.
 */
export interface LensEvent {
  id: string;
  contractId: string;
  type: 'contract' | 'system';
  ledger: number;
  /** RFC3339, exactly as the RPC reported it. */
  ledgerClosedAt: string;
  txHash: string;
  transactionIndex: number;
  operationIndex: number;
  inSuccessfulContractCall: boolean;
  /** Full decoded topic list. May be longer than 4 — see fixtures/README.md. */
  topics: DecodedValue[];
  /** Original base64 XDR topics. */
  topicsXdr: string[];
  value: DecodedValue;
  /** Original base64 XDR value. */
  valueXdr: string;
  /** Set when XDR decoding failed; the raw fields are still populated. */
  decodeError?: string | undefined;
  /** When this row was written, ISO 8601. */
  indexedAt: string;
  /**
   * `@soroban-lens/store`'s own version when this row was written (#184),
   * from `LENS_VERSION`. `undefined` for a row written before this column
   * existed — there is no way to recover that after the fact, so it is left
   * unattributed rather than guessed.
   */
  writtenByVersion?: string | undefined;
}

/**
 * Fee and Soroban resource usage for one transaction (#359).
 *
 * One row per transaction hash; a transaction emits N events (see `events.tx_hash`)
 * and the two tables join on `txHash`. Kept separate from `events` on purpose:
 * duplicating fee and resource usage on every event row would be waste, and
 * "give me the transaction" is a point lookup, not a GROUP BY.
 *
 * Every numeric field is a decimal string (i128 convention) except the three
 * counters, which are u32 and fit a JS safe integer. `resultMetaXdr` is kept
 * raw for the same reason `events.value_xdr` is: a decoder fix applies
 * retroactively without re-fetching from the network.
 */
export interface TransactionRecord {
  /** 64-character hex transaction hash. */
  txHash: string;
  /** Ledger the transaction was included in. */
  ledger: number;
  /** Envelope fee plus the resource fee, decimal stroops string. */
  feeCharged: string | null;
  /** The resource fee the meta reports, decimal stroops string. */
  resourceFee: string | null;
  /** Soroban instruction count. */
  instructions: number | null;
  /** Disk read bytes. */
  diskReadBytes: number | null;
  /** Write bytes. */
  writeBytes: number | null;
  /** Base64 `TransactionMeta`, kept for retroactive decode. */
  resultMetaXdr: string | null;
  /** When this row was written, ISO 8601. */
  capturedAt: string;
  /** Non-fatal decode issue; the successful fields are still populated. */
  decodeError?: string | undefined;
}

/** One named, typed field of a spec-decoded event (#33). */
export interface TypedField {
  /** Parameter name as declared in the contract's event spec. */
  name: string;
  /** Declared type, as the contract author wrote it: `i128`, `Address`, `Option<u64>`, a UDT's name. */
  type: string;
  /** Whether the value was carried in a topic (indexed) or in the event data. */
  location: 'topic' | 'data';
  /** JSON-safe value, with the same conventions as `DecodedValue.value`. */
  value: JsonValue;
}

/**
 * An event read through its contract's spec: `transfer { from, to, amount }`
 * rather than a symbol, two addresses and an i128. Additional to the generic
 * decoding, never a replacement for it.
 */
export interface TypedEvent {
  /** The matched event's declared name. */
  name: string;
  /** Where the spec came from: the contract's own Wasm, or the built-in Stellar Asset Contract spec. */
  source: 'wasm' | 'stellar-asset';
  /**
   * Hex hash of the Wasm whose spec decoded this event (#157). A contract
   * upgraded to new Wasm keeps one spec per version, and each event is read
   * with the version that was live at its ledger; this says which one that
   * was. Absent for the built-in Stellar Asset Contract spec.
   */
  wasmHash?: string;
  fields: TypedField[];
}

/**
 * What is known about one contract's spec. Stored per contract so the indexer
 * fetches it once rather than per event, and so a contract with no spec is
 * remembered as such instead of being asked about again on every batch.
 */
export interface ContractSpecRecord {
  contractId: string;
  /**
   * `wasm` — entries read from the contract's own Wasm.
   * `stellar-asset` — a Stellar Asset Contract; the built-in spec applies and no entries are stored.
   * `none` — looked up and nothing usable found; `error` says why.
   */
  source: 'wasm' | 'stellar-asset' | 'none';
  /** Hex hash of the Wasm the entries were read from, so an upgrade is detectable. */
  wasmHash?: string | undefined;
  /**
   * The first ledger at which this Wasm was the contract's code, when the
   * caller knows it (#157) — `lens spec import --from-ledger`. On save, a
   * `wasmHash` that differs from the contract's current one starts a new spec
   * version here; without it the store finds the ledger itself (see
   * `EventStore.saveContractSpec`). Ignored for records without a `wasmHash`.
   */
  fromLedger?: number | undefined;
  /** Base64 XDR `ScSpecEntry` values. Empty unless `source` is `wasm`. */
  entriesXdr: string[];
  /** How many SEP-48 events the spec declares — zero means nothing will ever match. */
  eventCount: number;
  /** Why the lookup produced nothing, when `source` is `none`. */
  error?: string | undefined;
  /** ISO 8601. */
  fetchedAt: string;
}

/**
 * One Wasm version of a contract's spec (#157): the entries read from that
 * Wasm, and the ledger from which it was the contract's code. A contract that
 * was never upgraded has one version, starting at ledger 0. Specs are stored
 * per Wasm hash, so two contracts running the same Wasm share its entries.
 */
export interface ContractSpecVersion {
  contractId: string;
  /** Hex hash of the Wasm. */
  wasmHash: string;
  /**
   * First ledger this version covers; it runs until the next version's
   * `fromLedger`. An event older than a contract's first recorded version is
   * read with that first version, the closest spec known for it.
   */
  fromLedger: number;
  /** Base64 XDR `ScSpecEntry` values. Empty when the Wasm carries no readable spec. */
  entriesXdr: string[];
  /** How many SEP-48 events this version declares. */
  eventCount: number;
  /** ISO 8601: when this Wasm's spec was first stored. */
  fetchedAt: string;
}

/** Filter for `EventStore.queryEvents`. All fields are ANDed. */
export interface EventQuery {
  contractId?: string | undefined;
  /**
   * Match events from any of these contracts — an OR, where `contractId` is
   * an equality. Mutually exclusive with `contractId` (a query that sets both
   * is rejected) and capped at MAX_QUERY_CONTRACT_IDS.
   */
  contractIds?: string[] | undefined;
  /**
   * Restrict to one event type (`contract` or `system`). Omitted means
   * "both", which is the only behaviour earlier versions had.
   */
  type?: 'contract' | 'system' | undefined;
  /**
   * Match a topic prefix: `['transfer']` matches any event whose first topic is
   * `transfer`. A `null` entry is a wildcard for that position.
   * Prefix rather than exact match, because events may carry more topics than
   * a filter can name.
   */
  topics?: (string | null)[] | undefined;
  /**
   * ScVal type per topic position, parallel to `topics` (#146): `['symbol']`
   * with `topics: ['transfer']` matches the symbol `transfer` but not the
   * string `"transfer"`. `null` (or a missing entry) leaves that position's
   * type unconstrained, so an untyped query behaves exactly as before. A type
   * with no value at the same position matches any value of that type.
   * Types are the lower-cased arm names `DecodedValue.type` uses.
   */
  topicTypes?: (string | null)[] | undefined;
  /** Inclusive lower bound on ledger sequence. */
  fromLedger?: number | undefined;
  /** Inclusive upper bound on ledger sequence. */
  toLedger?: number | undefined;
  /**
   * Inclusive lower bound on ledger close time, as seconds since the epoch.
   * Backed by the indexed `closed_at_unix` column.
   */
  fromTime?: number | undefined;
  /** Inclusive upper bound on ledger close time, as seconds since the epoch. */
  toTime?: number | undefined;
  /** Only events indexed strictly after this ISO timestamp (exclusive). Backed by idx_events_indexed_at. */
  indexedAfter?: string | undefined;
  txHash?: string | undefined;
  /**
   * Match any event mentioning this address — anywhere: a topic segment
   * (indexed or beyond the 4-segment ceiling) or nested inside the decoded
   * value. Backed by the event_addresses side table (#23), not the topic0..3
   * columns, so this finds addresses a topic filter structurally cannot.
   */
  address?: string | undefined;
  /**
   * Narrow `address` to one position (#147): `'topic0'`…`'topicN'`, or
   * `'value'` for anywhere inside the event data. For a SAC transfer, `topic1`
   * is the sender and `topic2` the recipient. Ignored without `address`.
   */
  addressPosition?: string | undefined;
  /**
   * Substring match against a decoded event's topics and value, via the
   * trigram full-text index (#32). At least 3 characters — trigram indexes
   * 3-character runs, so anything shorter matches nothing by construction.
   */
  search?: string | undefined;
  /**
   * Position of the transaction within its ledger. Paired with `txHash` or a
   * ledger bound it pins down one transaction's events exactly.
   */
  transactionIndex?: number | undefined;
  /** Position of the operation within its transaction. */
  operationIndex?: number | undefined;
  /** Match a declared typed field. All supplied equality/range constraints are ANDed. */
  typedField?: string | undefined;
  /** Exact rendered value for equality (including larger-than-64-bit integers). */
  typedValue?: string | undefined;
  /** Inclusive/exclusive integer bounds. Only values fitting a signed 64-bit integer are range-indexed. */
  typedGt?: string | undefined;
  typedGte?: string | undefined;
  typedLt?: string | undefined;
  typedLte?: string | undefined;
  /**
   * Order results by one typed field instead of by event id (#398). Needs the
   * typed field index; events without the field are left out. Ties fall back
   * to the event id, and `cursor` is then the opaque `nextCursor` of the
   * previous page (typed value plus event id), not an event id.
   */
  sortTypedField?: string | undefined;
  /** Compare `sortTypedField` as a 64-bit integer (default) or as text. */
  sortTypedAs?: 'numeric' | 'text' | undefined;
  /**
   * Include hidden contracts (#389) when no contract is named. A query that
   * names a contract with `contractId` / `contractIds` always sees it.
   */
  includeHidden?: boolean | undefined;
  /**
   * Restrict to successful contract calls. Omitted means "both" at the store
   * layer; the HTTP API sets this to true by default (#357) and exposes
   * `includeUnsuccessful=true` to opt back into the failed-call rows.
   */
  successfulOnly?: boolean | undefined;
  /** 1..1000. Defaults to 50. */
  limit?: number | undefined;
  /**
   * Keyset cursor: the event id a page continues from. With the default
   * `direction`, events strictly after it in `order`; with `'backward'`, events
   * strictly before it.
   */
  cursor?: string | undefined;
  /**
   * Which way to page from `cursor`. `'forward'` (the default) continues in
   * `order`; `'backward'` returns the page immediately before `cursor`, still
   * listed in `order`, so paging forward and then back returns the original page
   * exactly. `'backward'` with no cursor returns the last page.
   */
  direction?: 'forward' | 'backward' | undefined;
  /**
   * Skip the `COUNT(*)` and report `total: 0`. For callers that only follow new
   * events (the live stream) and would otherwise pay a full filtered count per
   * poll.
   */
  skipTotal?: boolean | undefined;
  /** "desc" (newest first, the default) or "asc". */
  order?: 'asc' | 'desc' | undefined;
  /**
   * Postgres-only (#410): a SQL/JSON path expression matched against the
   * decoded `topics_json` array via `jsonb_path_exists`, e.g.
   * `'$[*].value ? (@ == "transfer")'` or `'$[2].value.to ? (@ starts with "G")'`.
   * `topics`/`topicTypes` only let a filter name a fixed position's exact
   * rendered value; this reaches into nested map/vec topics and supports
   * jsonpath's own predicates, at the cost of being un-indexed (a sequential
   * `jsonb_path_exists` scan, not the GIN index `topics_json @>` uses).
   * `PostgresEventStore` rejects an empty string with `RangeError`; any other
   * malformed expression surfaces as Postgres' own "invalid input syntax for
   * type jsonpath" error from the query itself. `SqliteEventStore` rejects
   * this field outright, since SQLite's `json_extract` has no equivalent
   * predicate language.
   */
  topicsJsonPath?: string | undefined;
}

/** A page of query results plus the token for the next page. */
export interface EventPage {
  events: LensEvent[];
  /** Pass back as `cursor` for the next page. `null` when the page is the last. */
  nextCursor: string | null;
  /**
   * Pass back as `cursor` with `direction: 'backward'` for the previous page.
   * `null` when the page is the first.
   */
  prevCursor: string | null;
  /** Total rows matching the filter, ignoring limit/cursor. */
  total: number;
  /**
   * True when `total` came from a short-lived cache rather than a fresh
   * COUNT(*) — accurate as of up to `countCacheTtlMs` ago, not this instant.
   * COUNT(*) with a filter is a full scan of the matching rows; caching it is
   * what keeps a busy filter's response time from being dominated by a number
   * most callers show as "about N", not read to the row. Omitted (not false)
   * on an exact, freshly-computed count, so `total` on every page from before
   * this existed is unchanged.
   */
  totalIsEstimate?: true;
}

/** Aggregate view of one indexed contract. */
export interface ContractSummary {
  contractId: string;
  eventCount: number;
  firstLedger: number;
  lastLedger: number;
  lastSeenAt: string;
}

/** One page of contract summaries. */
export interface ContractPage {
  contracts: ContractSummary[];
  /** Pass back as `cursor` for the next page. `null` on the last page. */
  nextCursor: string | null;
}

/** What one address did with one contract, from the event_addresses index. */
export interface AddressContractSummary {
  contractId: string;
  eventCount: number;
  firstLedger: number;
  lastLedger: number;
}

/** Progress of one ingest stream, mirrored into storage so the API can report it. */
export interface StreamState {
  key: string;
  cursor: string;
  ledger: number;
  updatedAt: string;
  /** The RPC's latest ledger when this state was saved (#181). Absent on older rows. */
  latestLedger?: number;
  /** When `latestLedger` was observed (ISO). */
  latestLedgerSeenAt?: string;
  /**
   * When the indexer stopped this stream after repeated failures (#352).
   * Absent on a healthy stream; cleared by the next save of its position.
   */
  failedAt?: string;
  /** The error that stopped the stream. Present only with `failedAt`. */
  lastError?: string;
}

/**
 * Ledgers one stream skipped because the RPC node no longer held them (#345),
 * recorded so `lens doctor` can report them after the log line is gone.
 */
export interface IngestGapRecord {
  /** The stream's saved-position key, as in `StreamState.key`. */
  streamKey: string;
  contractId: string;
  /** First missing ledger, inclusive. */
  fromLedger: number;
  /** Last missing ledger, inclusive. */
  toLedger: number;
  /** When the gap was first detected (ISO). */
  detectedAt: string;
  /** The gap's events were read back from an archive. */
  backfilled: boolean;
}

/**
 * Result of comparing one stream's saved cursor against the events actually
 * stored for it (#415/#190) — a cursor must never point past the newest row
 * on disk, or a restart resumes the RPC past data that was never written.
 */
export interface CursorCheck {
  key: string;
  cursorLedger: number;
  maxStoredLedger: number | null;
  /** True when `cursorLedger` is ahead of everything actually stored. */
  aheadOfStorage: boolean;
}

/** One topic and how many events carry it in the first position. */
export interface TopicCount {
  topic: string;
  count: number;
}

/** Bucket widths supported by `EventStore.countByTimeBucket`. */
export type TimeBucket = 'minute' | 'hour' | 'day';

/** Aggregate functions over a numeric typed field. */
export type AggregateOp = 'sum' | 'count' | 'min' | 'max' | 'avg';

/** One bucket of a time-bucketed aggregate. */
export interface AggregateBucket {
  /** Bucket start, seconds since the epoch, aligned to the bucket width. */
  start: number;
  value: string;
}

/** Result of `EventStore.aggregateTypedField`. */
export interface AggregateResult {
  op: AggregateOp;
  typedField: string;
  bucket?: TimeBucket;
  /** The single aggregated value when not bucketed. */
  value?: string;
  /** One entry per bucket when bucketed, oldest first. */
  buckets?: AggregateBucket[];
}

/** A saved, reusable event filter, referenced by a short id. */
export interface SavedQuery {
  /** Short, shareable id (e.g. `a1b2c3`). */
  id: string;
  /** The stored EventQuery filter. */
  query: EventQuery;
  /** ISO 8601 when the query was saved. */
  createdAt: string;
}

/** Options for `EventStore.listTopics` (#153). */
export interface ListTopicsOptions {
  /**
   * Which indexed topic position to count, 0–3. Defaults to 0, which is what
   * earlier versions counted unconditionally.
   */
  position?: number | undefined;
  /** 1..1000. Defaults to 50. */
  limit?: number | undefined;
}

/** Events whose ledger closed in `[start, start + bucket width)`. */
export interface TimeBucketCount {
  /** Bucket start, seconds since the epoch, aligned to the bucket width. */
  start: number;
  count: number;
  firstLedger: number;
  lastLedger: number;
}

/** One contract's share of the database (#387). */
export interface ContractStorageStats {
  contractId: string;
  eventCount: number;
  /**
   * Approximate bytes: raw XDR (as stored, so after compression) plus the
   * decoded JSON columns. Excludes indexes and side tables, so it ranks
   * contracts by size rather than adding up to the file size.
   */
  approxBytes: number;
}

export interface StoreStatsOptions {
  /** Include `perContract` (#387). Computed by one grouped scan, then cached. */
  perContract?: boolean;
}

/**
 * An event whose raw XDR could not be parsed at all (#375). Stored out of band
 * so one unparseable event cannot block the page it arrived on; the raw
 * payload and the error are kept for later inspection or re-processing.
 */
export interface QuarantinedEvent {
  /** Original event id, when the source provided one. */
  id: string;
  contractId: string;
  type: 'contract' | 'system';
  ledger: number;
  /** RFC3339, exactly as the RPC reported it. */
  ledgerClosedAt: string;
  txHash: string;
  transactionIndex: number;
  operationIndex: number;
  inSuccessfulContractCall: boolean;
  /** Original base64 XDR topics, unparsed. */
  topicsXdr: string[];
  /** Original base64 XDR value, unparsed. */
  valueXdr: string;
  /** Why the raw XDR could not be parsed. */
  error: string;
  /** When this row was written, ISO 8601. */
  quarantinedAt: string;
}

export interface StoreStats {
  eventCount: number;
  contractCount: number;
  minLedger: number | null;
  maxLedger: number | null;
  /** Schema version the database is currently migrated to. */
  schemaVersion: number;
  /**
   * Events whose stored decode failed (`decode_error` is set). Kept rows stay
   * queryable by metadata; `redecode` retries them once the decoder improves.
   */
  decodeErrorCount: number;
  /** Events whose raw XDR could not be parsed and were quarantined (#375). */
  quarantineCount: number;
  /**
   * Size of the database file on disk, in bytes. `null` for a backend with no
   * file (`:memory:`), which is different from a file that is genuinely 0 bytes.
   */
  sizeBytes: number | null;
  /**
   * Size of the write-ahead log, in bytes, or `null` when there is no WAL.
   * Reported separately because a WAL that never checkpoints (#28) is exactly
   * the case where the total on disk surprises someone whose volume filled up.
   */
  walSizeBytes: number | null;
  /**
   * Compression ratio (stored / raw bytes) of `value_xdr` and
   * `topics_xdr_json` over a recent sample of rows (#187), via
   * `compressionRatioOf`. Below 1 means compression is winning on the
   * sample; `null` when there are no events to sample.
   */
  xdrCompressionRatio: number | null;
  /**
   * Largest contracts first, at most PER_CONTRACT_STATS_LIMIT of them. Only
   * present when asked for with `getStats({ perContract: true })` (#387).
   */
  perContract?: ContractStorageStats[];
  /** When `perContract` was computed; it is cached for a few minutes. */
  perContractComputedAt?: string;
}
