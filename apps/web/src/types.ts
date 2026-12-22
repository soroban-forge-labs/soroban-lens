/**
 * Mirrors Module 3's response shapes.
 *
 * Hand-written rather than generated, so the UI has no build-time dependency on
 * the API package. `packages/api/openapi.json` is the contract; regenerate with
 * an OpenAPI client generator if you would rather not maintain these by hand.
 * Generated: 2026-09-16
 */

export interface DecodedValue {
  /** ScVal arm: "symbol", "i128", "address", "map", "vec", "bytes", … */
  type: string;
  value: unknown;
}

/** One named, typed field of a spec-decoded event (#33). */
export interface TypedField {
  name: string;
  /** Declared type: "i128", "Address", "Option<u64>", a user-defined type's name. */
  type: string;
  location: 'topic' | 'data';
  value: unknown;
}

/** The event read through its contract's spec. Absent when there is no spec or no match. */
export interface TypedEvent {
  name: string;
  source: 'wasm' | 'stellar-asset';
  /** The Wasm whose spec decoded this event: the version live at its ledger (#157). */
  wasmHash?: string;
  fields: TypedField[];
}

export interface LensEvent {
  id: string;
  contractId: string;
  type: 'contract' | 'system';
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  transactionIndex: number;
  operationIndex: number;
  inSuccessfulContractCall: boolean;
  topics: DecodedValue[];
  topicsXdr: string[];
  value: DecodedValue;
  valueXdr: string;
  decodeError?: string;
  indexedAt: string;
  typed?: TypedEvent;
}

export interface EventPage {
  events: LensEvent[];
  nextCursor: string | null;
  prevCursor: string | null;
  total: number;
  /**
   * True when `total` came from the store's short-lived count cache rather
   * than a fresh COUNT(*) — accurate as of a few seconds ago, not this
   * instant. Omitted (not false) on an exact, freshly-computed count.
   */
  totalIsEstimate?: true;
  /**
   * Present on an empty contract page when the contract is indexed but nothing
   * matches the filters. An unindexed contract is a 404 instead.
   */
  emptyReason?: 'no_matching_events';
}

export interface ContractSummary {
  contractId: string;
  eventCount: number;
  firstLedger: number;
  lastLedger: number;
  lastSeenAt: string;
  /** Human-readable label assigned to the contract, when the API returns one (Module 3). */
  label?: string;
}

export interface ActivityBucket {
  start: string;
  count: number;
  firstLedger: number;
  lastLedger: number;
}

export interface ContractActivity {
  contractId: string;
  bucket: 'minute' | 'hour' | 'day';
  buckets: ActivityBucket[];
}

export interface Health {
  status: 'ok' | 'degraded';
  detail: string;
  version: string;
  network: string;
  uptimeSeconds: number;
  events: number;
  contracts: number;
  schemaVersion: number;
  /** Active RPC provider (#110); absent until the API reports it. */
  rpcProvider?: ActiveProvider;
  /** Contract ids whose streams are paused (#326); absent until the API reports it. */
  pausedContracts?: string[];
}

/**
 * The RPC endpoint the indexer is currently using (#110). `label` is a
 * human-readable name (e.g. "primary", "backup-1"), never the raw URL.
 */
export interface ActiveProvider {
  label: string;
  /** True when this is the configured primary endpoint, not a failover. */
  primary: boolean;
}

/**
 * One per indexer stream. `paused` is set when the stream was paused via
 * `lens contracts pause <id>` (#326); the poller skips it and resumes from
 * `cursor` when unpaused.
 */
export interface IndexerStream {
  key: string;
  cursor: string;
  ledger: number;
  updatedAt: string;
  /** True when this contract stream is paused. Absent on older API versions. */
  paused?: boolean;
}

/** `GET /status`: store statistics plus the indexer's stored cursors. */
export interface IndexerStatus {
  eventCount: number;
  contractCount: number;
  minLedger: number | null;
  maxLedger: number | null;
  schemaVersion: number;
  /** One per indexer stream. Empty until the indexer has run at least once. */
  streams: IndexerStream[];
  /** Absent on older API versions that predate provider reporting (#110). */
  activeProvider?: ActiveProvider;
}

export interface TopicCount {
  topic: string;
  count: number;
}

export interface ApiErrorBody {
  error: { code: string; message: string; parameter?: string };
}

export interface SpecEventField {
  name: string;
  type: string;
  location: 'topic' | 'data';
}

export interface SpecEvent {
  name: string;
  fields: SpecEventField[];
}

/** `GET /contracts/{id}/spec` — declared events and their field types. */
export interface ContractSpec {
  contractId: string;
  source: 'wasm' | 'stellar-asset';
  events: SpecEvent[];
}
