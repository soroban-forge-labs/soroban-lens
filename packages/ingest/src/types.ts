/*
 * Module 1 public data contract.
 *
 * `RawEvent` mirrors, field for field, one entry of the `events` array returned
 * by the Soroban RPC `getEvents` method with the default `xdrFormat: "base64"`.
 * It is deliberately a *transport* type: topics and values stay base64-encoded
 * XDR here. Decoding is Module 2's job (`soroban-lens/store`).
 *
 * Reference: https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/getEvents
 *
 * Downstream modules MUST NOT import this package just for the type — they
 * declare a structurally identical shape so that Person A and Person B can work
 * without a build-order dependency. Any change here is a breaking change to the
 * whole pipeline and needs a note in CONTRIBUTING.md.
 */
export interface RawEvent {
  /** Opaque unique event id, e.g. "0020166232959352832-0000000000". Sorts by ledger. */
  id: string;
  /**
   * RPC only emits "contract" and "system" event types. Verified against a
   * live node: since Protocol 23, `getEvents` no longer returns diagnostic
   * events at all (#144). See `EventType` below.
   */
  type: 'contract' | 'system';
  /** Ledger sequence number the event was emitted in. */
  ledger: number;
  /** RFC3339 close time of that ledger, e.g. "2026-09-15T19:22:52Z". */
  ledgerClosedAt: string;
  /** StrRink contract address ("C...") that emitted the event. */
  contractId: string;
  /** Event topics, each a base64-encoded XDR ScVal. */
  topic: string[];
  /** Event body, a base64-encoded XDR ScVal. */
  value: string;
  /** Hex transaction hash the event came from. */
  txHash: string;
  transactionIndex: number;
  operationIndex: number;
  inSuccessfulContractCall: boolean;
}

/** One page of events plus the cursor needed to fetch the next page. */
export interface EventBatch {
  events: RawEvent[];
  /** Opaque paging token; feed back as `cursor` to continue. */
  cursor: string;
  /** Latest ledger the RPC node knows about. */
  latestLedger: number;
  /** Oldest ledger still inside the node's retention window. */
  oldestLedger: number;
}

/**
 * The ledgers a node still serves, as `getHealth` reports them.
 *
 * Only the two ledgers the RPC actually reports: readers used to get
 * `latestLedgerCloseTime`/`oldestLedgerCloseTime` as permanent empty strings,
 * which looked like data and was not (#17). Nothing consumed them, so they are
 * gone rather than kept as a promise this module cannot keep.
 */
export interface RetentionState {
  /** Latest ledger the node knows about. */
  latestLedger: number;
  /** Oldest ledger still inside the node's retention window. */
  oldestLedger: number;
}

/** A topic filter segment: an exact base64 ScVal, or "*" to match any one segment. */
export type TopicSegment = string;

/**
 * Event classes `getEvents` actually serves.
 *
 * `diagnostic` was removed in #144. It was in this union, and in the
 * `--type` flag, but the RPC has not returned diagnostic events from
 * `getEvents` since Protocol 23 — they are only exposed through
 * `getTransaction`'s `diagnosticEventsXdr`, gated behind
 * `ENABLE_SOROBAN_DIAGNOSTIC_EVENTS=true` on the node. Keeping `diagnostic`
 * here meant `--type diagnostic` could never return anything, and any event it
 * *did* return would have fallen outside the store's two-valued `type` column.
 * The flag, this union, and the store now agree on the two types the RPC emits.
 *
 * Verified against:
 *   https://docs.rs/soroban-client/latest/soroban_client/soroban_rpc/enum.EventType.html
 *   ("Since protocol 23: Diagnostic events are no longer returned by get_events")
 */
export type EventType = 'contract' | 'system';

export interface EventFilter {
  type?: EventType;
  /** Max 5 contract ids per filter (RPC limit). */
  contractIds?: string[];
  /** Max 5 topic filters per filter, each 1-4 segments (RPC limit). */
  topics?: TopicSegment[][];
}

export interface PollerOptions {
  /** Contract ids to watch. RPC allows at most 5 per filter. */
  contractIds: string[];
  /**
   * Expected network passphrase, e.g. from `NETWORKS[network].networkPassphrase`.
   *
   * When set, the poller calls `getNetwork` once before the first poll and
   * throws `NetworkPassphraseMismatchError` if the node reports a different
   * passphrase (#139).
   */
  networkPassphrase?: string;
  /**
   * Which class of events to stream. Defaults to `contract`, which is the
   * behaviour every existing caller already gets. `diagnostic` is not a
   * valid value (#144).
   */
  eventType?: EventType;
  /** Ledger to start from when no cursor is stored. Defaults to "as far back as retention allows". */
  startLedger?: number;
  /**
   * Start streams that have no saved cursor at the node's latest ledger,
   * resolved once at startup (#361), instead of backfilling from retention.
   * Streams that already have a cursor are unaffected: a warm restart resumes
   * from its cursor and logs that this option was ignored.
   *
   * Mutually exclusive with `startLedger` at the CLI layer; when both reach
   * the poller, `startLedger` wins (it is the more explicit of the two).
   */
  fromNow?: boolean;
  /**
   * Last ledger to read, inclusive. The stream ends cleanly once the range
   * is exhausted.
   */
  endLedger?: number;
  /** Events per RPC page, 1..10000. Defaults to 200. The starting size when `pageSizeBounds` is set. */
  pageSize?: number;
  /**
   * Let the page size adapt within these bounds (#14): doubling while pages
   * come back full and fast, halving on slow pages and failed requests.
   * Omitted, the page size stays fixed at `pageSize`.
   */
  pageSizeBounds?: { min: number; max: number; fastMs?: number; slowMs?: number };
  /**
   * How many of the most recent ledgers to re-read whenever the tip moves,
   * comparing them with what was stored (#3). Defaults to 3; 0 turns it off.
   * Only runs when the poller has a `reorgStore` to compare against.
   */
  reorgDepth?: number;
  /** Milliseconds to wait after catching up to the tip. Defaults to 2000. */
  pollIntervalMs?: number;
  /** Maximum idle-poll interval after repeated empty pages. Defaults to 30000. */
  maxPollIntervalMs?: number;
  /**
   * Idle-poll interval for individual contracts, keyed by contract id (#347).
   * A contract not listed here uses `pollIntervalMs`. Each contract is
   * scheduled on its own, so a quiet contract polled every minute does not
   * hold back a busy one polled every second.
   */
  streamPollIntervalMs?: Record<string, number>;
  /**
   * Random spread applied to every idle wait, as a fraction of the interval
   * (#346): 0.1 means each wait lands anywhere in ±10% of it. Without it,
   * every stream on the same interval hits the RPC node at the same instant.
   * Defaults to 0.1; 0 turns it off, for tests that assert exact waits.
   */
  pollJitter?: number;
  /**
   * Consecutive failed polls after which one stream is marked failed and
   * stopped, while the others carry on (#352). Counts every failed poll,
   * including exhausted retries during an RPC outage. Undefined or 0 retries
   * forever, which is the behaviour before this option existed.
   */
  maxConsecutiveFailures?: number;
  /** Milliseconds without RPC tip advancement before reporting a stall. Defaults to 60000. */
  stalledThresholdMs?: number;
  /** Extra topic filters, base64 ScVal segments or "*". */
  topics?: TopicSegment[][];
  /**
   * Maximum number of filter chunks polled concurrently when the contract
   * set is split across more than one RPC filter. Defaults to 4.
   */
  chunkConcurrency?: number;
  /**
   * Lag (in ledgers) below which a stream is considered caught up to the tip
   * and therefore "live" (#381). Defaults to 5.
   */
  liveLagThreshold?: number;
  /**
   * How often to re-check the node's protocol version via `getVersionInfo` /
   * `getNetwork` (#384). Defaults to 60000 (one minute).
   */
  versionCheckIntervalMs?: number;
  /**
   * Maximum in-memory size of a batch, measured on the raw XDR size of the
   * events (base64-decoded topic and value bytes, plus the event's other
   * fields). The poller flushes the batch when either this limit or the
   * event-count limit is reached (#370). Defaults to 8 MiB (8 * 1024 * 1024).
   */
  maxBatchBytes?: number;
  /**
   * How often to emit a periodic per-stream summary line at `info` level
   * (#380). Each summary reports the number of events indexed since the last
   * summary, the current ledger, and the lag behind the tip. Defaults to
   * 60000 ms (one minute); 0 disables the summary.
   */
  summaryIntervalMs?: number;
  /**
   * Clock used to schedule and timestamp summaries, in milliseconds since the
   * epoch. Defaults to `Date.now`. Injecting a fake clock makes the periodic
   * summary testable without waiting on wall time.
   */
  now?: () => number;
  /**
   * Sink for periodic summary lines. Defaults to writing one `info`-level line
   * per stream to the console. Receives the summary payload so callers can
   * route it to their own logger.
   */
  onSummary?: (summary: StreamSummary) => void;
  /** Depth of the bounded fetch -> write queue (#371). Defaults to 16. */
  queueDepth?: number;
}

/**
 * Whether a stream is still catching up on historical ledgers or has reached
 * the network tip (#381).
 */
export type StreamMode = 'backfill' | 'live';

/**
 * Protocol version and network passphrase reported by the RPC node (#384).
 */
export interface ProtocolVersionInfo {
  /** Protocol version reported by `getVersionInfo`, e.g. 23. */
  protocolVersion: number;
  /** Network passphrase reported by `getNetwork`. */
  networkPassphrase: string;
}

/**
 * One periodic per-stream summary line (#380).
 *
 * Emitted every `summaryIntervalMs` while the poller is running, so operators
 * get a heartbeat at `info` level instead of silence or noise.
 */
export interface StreamSummary {
  /** Events indexed since the previous summary. */
  eventsIndexed: number;
  /** Current ledger the stream has reached. */
  currentLedger: number;
  /** How far behind the RPC tip the stream is, in ledgers. */
  lag: number;
  /** Milliseconds since the epoch when the summary was produced. */
  timestampMs: number;
}

/**
 * Per-filter-chunk cursor state. When contract ids are split across more
 * than one RPC filter, each chunk advances its own cursor independently.
 */
export interface ChunkCursor {
  /** Index of the filter chunk this cursor belongs to. */
  chunkIndex: number;
  /** Contract ids covered by this chunk (max 5). */
  contractIds: string[];
  /** Opaque paging token for this chunk; empty means "start from ledger". */
  cursor: string;
  /** True once this chunk has reached `endLedger` or the tip. */
  exhausted: boolean;
}

/** Snapshot of all per-chunk cursors, suitable for persistence. */
export interface ChunkState {
  chunks: ChunkCursor[];
}
