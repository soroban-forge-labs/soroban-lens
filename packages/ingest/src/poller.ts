import {
  buildFilters,
  compareRawEvents,
  MAX_PAGE_SIZE,
  type GetEventsArgs,
  type RpcReadClient,
} from './rpc-client.js';
import { assertContractIds } from './contract-id.js';
import { MemoryFactoryChildStore, childFromEvent, type FactoryChild, type FactoryChildStore, type FactoryConfig } from './factory.js';
import { MemoryCursorStore, type CursorState, type CursorStore } from './cursor.js';
import { compareRetention, describeRetentionGap } from './retention.js';
import { RetryExhaustedError, sleep as defaultSleep } from './retry.js';
import type { EventBatch, EventFilter, PollerOptions, RawEvent, RetentionState } from './types.js';
import type { IngestMetrics } from './metrics.js';
import { AdaptivePageSize } from './page-size.js';
import { logRpcPages } from './request-log.js';
import { DEFAULT_REORG_DEPTH, describeReorg, diffLedgerWindow, isEmptyDiff, type ReorgStore } from './reorg.js';

/**
 * Default byte ceiling for a single in-memory batch (#370). Measured on the
 * raw XDR size of the events (base64-decoded `value` plus each `topic`
 * segment), so a handful of very large events cannot blow up memory even
 * though the event count is still under the page limit.
 */
export const DEFAULT_MAX_BATCH_BYTES = 4 * 1024 * 1024;

/** Default depth of the bounded fetch -> write queue (#371). */
export const DEFAULT_QUEUE_DEPTH = 16;

/**
 * Raw XDR size of an event: the decoded byte length of its base64 `value`
 * plus the decoded length of every `topic` segment. Cheap and allocation-free
 * (base64 length is derived arithmetically), which is what makes it usable on
 * every event of every poll.
 */
export function rawEventBytes(event: RawEvent): number {
  let bytes = base64DecodedLength(event.value);
  for (const topic of event.topic ?? []) bytes += base64DecodedLength(topic);
  return bytes;
}

function base64DecodedLength(value: string | undefined): number {
  if (!value) return 0;
  let len = value.length;
  if (len === 0) return 0;
  let padding = 0;
  if (value.charCodeAt(len - 1) === 61 /* '=' */) {
    padding++;
    if (len > 1 && value.charCodeAt(len - 2) === 61) padding++;
  }
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

/**
 * Splits events into batches bounded by both event count and raw byte size
 * (#370). An event larger than the byte ceiling on its own is still emitted,
 * alone, so a single oversized event can never stall the stream.
 */
export function batchByBytes(
  events: readonly RawEvent[],
  maxEvents: number,
  maxBytes: number,
): RawEvent[][] {
  const batches: RawEvent[][] = [];
  let current: RawEvent[] = [];
  let currentBytes = 0;
  for (const event of events) {
    const size = rawEventBytes(event);
    if (
      current.length > 0 &&
      (current.length >= maxEvents || currentBytes + size > maxBytes)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(event);
    currentBytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** Result of diffing a new contract set against the running streams (#369). */
export interface ContractStreamDiff {
  added: string[];
  removed: string[];
  unchanged: string[];
}

/**
 * Diffs a newly configured contract set against the currently running one.
 * Order-insensitive; duplicates in the new set are ignored.
 */
export function diffContractStreams(
  active: readonly string[],
  next: readonly string[],
): ContractStreamDiff {
  const activeSet = new Set(active);
  const nextSet = new Set(next);
  const added: string[] = [];
  const removed: string[] = [];
  const unchanged: string[] = [];
  for (const id of nextSet) {
    if (activeSet.has(id)) unchanged.push(id);
    else added.push(id);
  }
  for (const id of activeSet) {
    if (!nextSet.has(id)) removed.push(id);
  }
  return { added, removed, unchanged };
}

/** Human-readable summary of a contract reload, for the log line (#369). */
export function describeContractStreamDiff(diff: ContractStreamDiff): string {
  const fmt = (ids: readonly string[]) => (ids.length === 0 ? 'none' : ids.join(', '));
  return (
    `contract reload: added [${fmt(diff.added)}], ` +
    `removed [${fmt(diff.removed)}], ` +
    `unchanged [${fmt(diff.unchanged)}]`
  );
}

/**
 * Bounded FIFO queue between fetch and store write (#371). `enqueue` awaits
 * when the queue is at capacity, so a slow store applies backpressure to the
 * poller instead of letting buffered batches grow without bound.
 */
export class BoundedQueue<T> {
  readonly #capacity: number;
  readonly #items: T[] = [];
  readonly #waiters: Array<() => void> = [];
  readonly #onDepth: ((depth: number) => void) | undefined;

  constructor(capacity: number, onDepth?: (depth: number) => void) {
    if (!Number.isFinite(capacity) || capacity < 1) {
      throw new RangeError('queue capacity must be a finite number of at least 1');
    }
    this.#capacity = Math.floor(capacity);
    this.#onDepth = onDepth;
  }

  get depth(): number {
    return this.#items.length;
  }

  get capacity(): number {
    return this.#capacity;
  }

  /** Adds an item, waiting for room when the queue is full. */
  async enqueue(item: T): Promise<void> {
    while (this.#items.length >= this.#capacity) {
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
    this.#items.push(item);
    this.#onDepth?.(this.#items.length);
  }

  /** Removes the oldest item, waking one waiting producer. */
  dequeue(): T | undefined {
    const item = this.#items.shift();
    if (item !== undefined) {
      this.#onDepth?.(this.#items.length);
      const waiter = this.#waiters.shift();
      if (waiter) waiter();
    }
    return item;
  }

  get size(): number {
    return this.#items.length;
  }
}

/**
 * The poller refuses to start when the node's passphrase does not match the
 * one for the configured network (#139).
 */
export class NetworkPassphraseMismatchError extends Error {
  readonly expected: string;
  readonly actual: string;
  readonly rpcUrl: string;
  constructor(expected: string, actual: string, rpcUrl: string) {
    super(
      `Network passphrase mismatch at ${rpcUrl}: the node reports "${actual}", ` +
        `but the configured network expects "${expected}". ` +
        `Refusing to index because every stored event would be labelled with ` +
        `the wrong network. Point the RPC URL at a node on the selected network, ` +
        `or select the network the node is actually on.`,
    );
    this.name = 'NetworkPassphraseMismatchError';
    this.expected = expected;
    this.actual = actual;
    this.rpcUrl = rpcUrl;
  }
}

import { PageRetry, type PageHandler, type PageRetryOptions } from './page-retry.js';

export interface PollerDeps {
  /** Narrow read surface (#143): LensRpcClient, FailoverRpcClient, or a replay client. */
  client: RpcReadClient;
  cursors?: CursorStore;
  /**
   * Factory contracts to follow (#355): an announcement from one starts a
   * stream for the deployed contract from the announcing ledger.
   */
  factories?: FactoryConfig[];
  /** Where followed children are remembered across restarts. Defaults to memory. */
  factoryChildren?: FactoryChildStore;
  /**
   * Base id for the stream's saved position. Every contract derives its own
   * key from this prefix (`<base>:<contractId>`), so adding or removing a
   * contract does not shift anyone else's position (#142).
   *
   * Defaults to the host of the RPC URL.
   */
  cursorKey?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
  log?: (message: string) => void;
  /**
   * Debug-level log (#349): one line per `getEvents` page with the stream,
   * latency, event count and ledger range. Off unless given; nothing it
   * writes goes to `log`.
   */
  debug?: (message: string) => void;
  metrics?: IngestMetrics;
  /**
   * Where stored events are read back for reorg checks (#3). Without one there
   * is nothing to compare against, so no check runs.
   */
  reorgStore?: ReorgStore;
  /**
   * Stores each page before its cursor is saved (#364). When it throws, the
   * stream backs off and fetches the same page again from its starting
   * cursor, up to `pageRetry.retries` times, instead of failing out to the
   * startup path. Without one, pages are only yielded, as before.
   */
  processPage?: PageHandler;
  pageRetry?: PageRetryOptions;
  /**
   * Called after every completed poll, including polls that yield no events
   * (#207). Lets a caller refresh a heartbeat on a quiet contract, where the
   * stream yields nothing for minutes at a time.
   */
  onPoll?: (progress: PollerPollProgress) => void;
  /**
   * Byte ceiling for a single in-memory batch (#370), measured on the raw XDR
   * size of the events. Defaults to {@link DEFAULT_MAX_BATCH_BYTES} (4 MiB).
   */
  maxBatchBytes?: number;
  /**
   * Depth of the bounded fetch -> write queue (#371). When full, the poller
   * waits instead of buffering more. Defaults to {@link DEFAULT_QUEUE_DEPTH}.
   */
  queueDepth?: number;
  /**
   * Source of random numbers in [0, 1) for poll jitter (#346). Defaults to
   * `Math.random`; a test passes a seeded one to make the spread reproducible.
   */
  random?: () => number;
  /**
   * Where to backfill ledgers a stream lost to RPC retention (#345). When a
   * saved cursor falls out of the node's window, the missing ledgers are read
   * from here before the stream carries on from the node's oldest ledger.
   * Without one the gap is only recorded.
   */
  archive?: ArchiveEventSource;
  /**
   * Called when a stream loses ledgers to RPC retention (#345), and again once
   * an archive has backfilled them. Lets a caller persist the gap so
   * `lens doctor` can report it after the log line has scrolled away.
   */
  onGap?: (gap: IngestGap) => void | Promise<void>;
  /**
   * Called when a stream reaches `maxConsecutiveFailures` and is stopped
   * (#352), so a caller can surface it, for example on `/status`.
   */
  onStreamFailed?: (failure: StreamFailure) => void | Promise<void>;
}

/** The narrow archive surface the poller needs; `StellarArchiveSource` satisfies it. */
export interface ArchiveEventSource {
  getEvents(args: { startLedger: number; endLedger: number; filters: EventFilter[]; limit: number }): Promise<EventBatch>;
}

/** Ledgers a stream skipped because the RPC node no longer held them (#345). */
export interface IngestGap {
  /** The stream's saved-position key. */
  cursorKey: string;
  contractId: string;
  /** First missing ledger: the one after the stream's last saved position. */
  fromLedger: number;
  /** Last missing ledger: the one before the node's oldest retained ledger. */
  toLedger: number;
  /** ISO time the gap was detected. */
  detectedAt: string;
  /** True once the gap's events were read from an archive. */
  backfilled: boolean;
}

/** A stream stopped after too many consecutive failed polls (#352). */
export interface StreamFailure {
  cursorKey: string;
  contractId: string;
  consecutiveFailures: number;
  /** Message of the last error. */
  error: string;
  /** ISO time the stream was stopped. */
  failedAt: string;
}

export const APPROX_LEDGER_SECONDS = 5;
/** Default spread of every idle wait, as a fraction of the interval (#346). */
export const DEFAULT_POLL_JITTER = 0.1;
/** Ledgers read from an archive per request while backfilling a gap (#345). */
export const ARCHIVE_BACKFILL_WINDOW_LEDGERS = 4096;

/**
 * An idle interval with up to ±`ratio` of random spread (#346), so streams
 * on the same interval stop landing on the RPC node at the same moment.
 * `random` returns values in [0, 1), like `Math.random`.
 */
export function jitteredInterval(ms: number, ratio: number, random: () => number): number {
  if (ratio <= 0 || ms <= 0) return ms;
  return ms + (random() * 2 - 1) * ratio * ms;
}
export const DEFAULT_POLL_INTERVAL_MS = 2000;
export const DEFAULT_MAX_POLL_INTERVAL_MS = 30_000;
export const DEFAULT_STALLED_THRESHOLD_MS = 60_000;
export const DEFAULT_CHUNK_CONCURRENCY = 4;
/** Lag (in ledgers) at or below which a stream is considered live (#381). */
export const DEFAULT_LIVE_LAG_THRESHOLD = 5;
/** How often the node's protocol version is re-checked (#384). */
export const DEFAULT_VERSION_CHECK_INTERVAL_MS = 60_000;
/** How often a one-line-per-stream summary is logged (#380). */
export const DEFAULT_SUMMARY_INTERVAL_MS = 60_000;

/** Log backfill progress every N pages (#376). */
export const DEFAULT_PROGRESS_LOG_EVERY_PAGES = 10;

/**
 * Backfill progress and ETA (#376). `current` is the ledger reached so far,
 * `start` the ledger the backfill began at, and `end` the known end (an end
 * ledger or the current tip). `ledgersPerSecond` is recent throughput; when it
 * is null or non-positive no ETA can be given.
 */
export function backfillProgress(
  current: number,
  start: number,
  end: number,
  ledgersPerSecond: number | null,
): { percent: number; etaSeconds: number | null } {
  const span = end - start;
  if (span <= 0) return { percent: 100, etaSeconds: 0 };
  const done = Math.min(Math.max(current - start, 0), span);
  const percent = Math.min(100, Math.max(0, (done / span) * 100));
  const remaining = span - done;
  if (remaining <= 0) return { percent: 100, etaSeconds: 0 };
  if (ledgersPerSecond === null || !Number.isFinite(ledgersPerSecond) || ledgersPerSecond <= 0) {
    return { percent, etaSeconds: null };
  }
  return { percent, etaSeconds: Math.ceil(remaining / ledgersPerSecond) };
}

export interface PollerProgress {
  cursor: string;
  ledger: number;
  latestLedger: number;
  caughtUp: boolean;
  reachedEndLedger: boolean;
  lagLedgers: number;
  lagSeconds: number;
  /**
   * Measured lag (#134): seconds between the last event's ledger close time
   * and now. Null on an empty page, where no close time is known — use
   * `lagSeconds` then.
   */
  measuredLagSeconds: number | null;
  /**
   * True when `latestLedger` came from the persisted last-seen tip rather than
   * a fresh RPC response (#382).
   */
  latestLedgerStale?: boolean;
  /** Protocol version reported by the node, when known (#384). */
  protocolVersion?: number | null;
}

/**
 * Reported after every completed poll, whether or not it produced events
 * (#207). Carries the stream identity so a caller can key per-stream state
 * such as a heartbeat file.
 */
export interface PollerPollProgress extends PollerProgress {
  /** The stream's saved-position key; unique per contract stream. */
  cursorKey: string;
  /** The contract this poll covered, or `*` for an unfiltered stream. */
  contractId: string;
  /** Events yielded by this poll; zero on a quiet contract. */
  eventCount: number;
}

/**
 * One definition of lag, so the CLI, the metrics endpoint (#1) and the API
 * cannot each compute a slightly different number.
 */
export function ingestionLag(
  ledger: number,
  latestLedger: number,
  lastClosedAt?: string,
  now: number = Date.now(),
): {
  lagLedgers: number;
  lagSeconds: number;
  measuredLagSeconds: number | null;
} {
  const lagLedgers = Math.max(0, latestLedger - ledger);
  // Every event carries its ledger's close time, so the real age of the last
  // event is free; the 5 s estimate is only the fallback for empty pages.
  const closed = lastClosedAt ? Date.parse(lastClosedAt) : Number.NaN;
  const measuredLagSeconds = Number.isNaN(closed) ? null : Math.max(0, Math.round((now - closed) / 1000));
  return { lagLedgers, lagSeconds: lagLedgers * APPROX_LEDGER_SECONDS, measuredLagSeconds };
}

/**
 * The key stored cursors are saved under. Covers the contract ids plus the
 * filter knobs that change what "the stream" is (#127): switching --topic or
 * --type must start a new stream rather than resume mid-history with a
 * different filter.
 */
export function defaultCursorKey(
  rpcUrl: string,
  contractIds: readonly string[] = [],
  filters: { eventType?: string | undefined; topics?: readonly (readonly string[])[] | undefined } = {},
): string {
  const host = safeHost(rpcUrl);
  const ids = [...contractIds].sort().join(',') || 'all-contracts';
  const eventType = filters.eventType ?? 'contract';
  const topics = filters.topics ?? [];
  if (eventType === 'contract' && topics.length === 0) return `${host}-${shortHash(ids)}`;
  // Topic filters are order-sensitive within a filter (positional) but not
  // between filters (any may match), so each is kept as is and the list sorted.
  const topicPart = topics.map((t) => t.join('/')).sort().join('|');
  return `${host}-${shortHash(`${ids};type=${eventType};topics=${topicPart}`)}`;
}

/** Derive a per-contract cursor key from a caller-named base key (#142). */
export function contractCursorKey(baseKey: string, contractId: string): string {
  return `${baseKey}:${contractId}`;
}

type StreamMode = 'backfill' | 'live';

export class EventPoller {
  #client: RpcReadClient;
  readonly #cursors: CursorStore;
  readonly #factories: FactoryConfig[];
  readonly #factoryChildren: FactoryChildStore;
  readonly #key: string;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #signal: AbortSignal | undefined;
  readonly #log: (message: string) => void;
  readonly #options: PollerOptions;
  readonly #metrics: IngestMetrics | undefined;
  readonly #pageRetry: PageRetry | undefined;
  readonly #reorgStore: ReorgStore | undefined;
  readonly #onPoll: ((progress: PollerPollProgress) => void) | undefined;
  readonly #explicitCursorKey: boolean;
  readonly #random: () => number;
  readonly #archive: ArchiveEventSource | undefined;
  readonly #onGap: ((gap: IngestGap) => void | Promise<void>) | undefined;
  readonly #onStreamFailed: ((failure: StreamFailure) => void | Promise<void>) | undefined;
  readonly #maxBatchBytes: number;
  readonly #queueDepth: number;
  /** Active per-contract streams, keyed by contract id, for SIGHUP reloads (#369). */
  readonly #activeStreams = new Map<string, { contractId: string; filter: EventFilter; key: string; cursor: string | undefined; startLedger: number | undefined; done: boolean }>();
  #streamsRef: Array<{ contractId: string; filter: EventFilter; key: string; cursor: string | undefined; startLedger: number | undefined; done: boolean }> = [];
  #reloadPending: string[] | undefined;
  #reloadWaiters: Array<() => void> = [];

  constructor(options: PollerOptions, deps: PollerDeps) {
    assertContractIds(options.contractIds);
    this.#options = options;
    this.#client = deps.debug ? logRpcPages(deps.client, deps.debug) : deps.client;
    this.#cursors = deps.cursors ?? new MemoryCursorStore();
    this.#factories = deps.factories ?? [];
    this.#factoryChildren = deps.factoryChildren ?? new MemoryFactoryChildStore();
    this.#explicitCursorKey = deps.cursorKey !== undefined;
    this.#key = deps.cursorKey ?? defaultCursorKey(deps.client.rpcUrl, options.contractIds, {
      eventType: options.eventType,
      topics: options.topics,
    });
    this.#sleep = deps.sleep ?? defaultSleep;
    this.#now = deps.now ?? Date.now;
    this.#signal = deps.signal;
    this.#pageRetry = deps.processPage
      ? new PageRetry(deps.processPage, deps.pageRetry ?? {}, {
          sleep: deps.sleep ?? defaultSleep,
          log: deps.log ?? (() => {}),
          onRetry: () => deps.metrics?.pageRetried(),
        })
      : undefined;
    this.#log = deps.log ?? (() => {});
    this.#metrics = deps.metrics;
    this.#reorgStore = deps.reorgStore;
    this.#onPoll = deps.onPoll;
    this.#random = deps.random ?? Math.random;
    this.#archive = deps.archive;
    this.#onGap = deps.onGap;
    this.#onStreamFailed = deps.onStreamFailed;
    this.#maxBatchBytes = options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES;
    if (!Number.isFinite(this.#maxBatchBytes) || this.#maxBatchBytes < 1) {
      throw new RangeError('maxBatchBytes must be a finite number of at least 1');
    }
    this.#queueDepth = options.queueDepth ?? DEFAULT_QUEUE_DEPTH;
  }

  get cursorKey(): string {
    return this.#key;
  }

  /**
   * Counts the events dedupe dropped from this round, per contract (#351). A
   * sudden rise usually means a cursor that stopped advancing.
   */
  #countDuplicates(all: readonly RawEvent[], fresh: readonly RawEvent[]): void {
    if (!this.#metrics || all.length === fresh.length) return;
    // Counted, not matched: the same event object can appear twice in a page.
    const dropped = new Map<string, number>();
    for (const e of all) dropped.set(e.contractId, (dropped.get(e.contractId) ?? 0) + 1);
    for (const e of fresh) dropped.set(e.contractId, dropped.get(e.contractId)! - 1);
    for (const [contractId, n] of dropped) this.#metrics.eventsDeduplicated(n, contractId);
  }

  /**
   * Swap the RPC client used for subsequent requests (#368). In-flight pages
   * keep the client they started with; the next page fetch picks up the new
   * one, so rotated credentials take effect without restarting the indexer.
   */
  setClient(client: RpcReadClient): void {
    this.#client = client;
  }

  get maxBatchBytes(): number {
    return this.#maxBatchBytes;
  }

  /**
   * Reloads the contract list (#369): diffs `contractIds` against the running
   * streams, starts streams for added contracts, stops streams for removed
   * ones, and leaves unchanged streams untouched. Safe to call from a SIGHUP
   * handler; the change is applied at the next poll boundary.
   */
  reloadContracts(contractIds: readonly string[]): ContractStreamDiff {
    assertContractIds(contractIds);
    const active = [...this.#activeStreams.keys()];
    const diff = diffContractStreams(active, contractIds);
    this.#log(describeContractStreamDiff(diff));
    if (diff.added.length === 0 && diff.removed.length === 0) return diff;
    this.#reloadPending = [...contractIds];
    for (const waiter of this.#reloadWaiters.splice(0)) waiter();
    return diff;
  }

  /** Applies a pending reload at a poll boundary, returning the new stream list. */
  async #applyPendingReload(
    streams: Array<{ contractId: string; filter: EventFilter; key: string; cursor: string | undefined; startLedger: number | undefined; done: boolean }>,
  ): Promise<Array<{ contractId: string; filter: EventFilter; key: string; cursor: string | undefined; startLedger: number | undefined; done: boolean }>> {
    if (!this.#reloadPending) return streams;
    const nextIds = this.#reloadPending;
    this.#reloadPending = undefined;
    const eventType = this.#options.eventType ?? 'contract';
    const filterOpts = { eventType, topics: this.#options.topics };
    const activeById = new Map(streams.map((s) => [s.contractId, s]));
    const nextSet = new Set(nextIds);
    const nextStreams: typeof streams = [];
    let anyNeedBackfill = false;
    for (const id of nextIds) {
      const existing = activeById.get(id);
      if (existing) {
        nextStreams.push(existing);
        continue;
      }
      const key = this.#explicitCursorKey
        ? contractCursorKey(this.#key, id)
        : defaultCursorKey(this.#client.rpcUrl, [id], filterOpts);
      const stream = {
        contractId: id,
        filter: buildFilters([id], this.#options.topics, eventType)[0]!,
        key,
        cursor: undefined as string | undefined,
        startLedger: undefined as number | undefined,
        done: false,
      };
      const saved = await this.#cursors.load(key);
      if (saved) {
        await this.#warnAboutRetentionGap(saved);
        this.#log(`resuming from cursor ${saved.cursor} (ledger ${saved.ledger}) [${id}]`);
        stream.cursor = saved.cursor;
      } else {
        anyNeedBackfill = true;
      }
      nextStreams.push(stream);
    }
    // Removed streams simply drop out; their cursors stay in the store so a
    // later re-add resumes where it left off.
    for (const id of activeById.keys()) {
      if (!nextSet.has(id)) this.#log(`stopped stream for contract ${id}`);
    }
    if (anyNeedBackfill) {
      const { latestLedger, oldestLedger } = await this.#client.retention();
      const requested = this.#options.startLedger ?? oldestLedger;
      const startLedger = Math.min(Math.max(requested, oldestLedger), latestLedger);
      for (const s of nextStreams) {
        if (!s.cursor && s.startLedger === undefined) s.startLedger = startLedger;
      }
    }
    this.#activeStreams.clear();
    for (const s of nextStreams) this.#activeStreams.set(s.contractId, s);
    return nextStreams;
  }

  async #verifyNetworkPassphraseIfConfigured(): Promise<void> {
    const expected = this.#options.networkPassphrase;
    if (!expected) return;
    const { passphrase } = await this.#client.getNetwork();
    if (passphrase !== expected) {
      throw new NetworkPassphraseMismatchError(expected, passphrase, this.#client.rpcUrl);
    }
  }

  async #warnAboutRetentionGap(saved: CursorState): Promise<void> {
    let current: RetentionState;
    try {
      current = await this.#client.retention();
    } catch (error) {
      this.#log(
        `could not read the node's retention window before resuming: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    const warning = describeRetentionGap(
      compareRetention(saved, current),
      saved.updatedAt || undefined,
    );
    if (warning) this.#log(warning);
  }

  async *stream(): AsyncGenerator<EventBatch & { progress: PollerProgress }> {
    const bounds = this.#options.pageSizeBounds;
    const pager = new AdaptivePageSize({
      initial: this.#options.pageSize ?? 200,
      min: bounds?.min ?? this.#options.pageSize ?? 200,
      max: bounds?.max ?? this.#options.pageSize ?? 200,
      ...(bounds?.fastMs !== undefined ? { fastMs: bounds.fastMs } : {}),
      ...(bounds?.slowMs !== undefined ? { slowMs: bounds.slowMs } : {}),
    });
    const reorgDepth = this.#options.reorgDepth ?? DEFAULT_REORG_DEPTH;
    let lastReorgCheckTip: number | undefined;
    const baseIdleMs = this.#options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const maxIdleMs = this.#options.maxPollIntervalMs ?? Math.max(baseIdleMs, DEFAULT_MAX_POLL_INTERVAL_MS);
    assertIdlePollingIntervals(baseIdleMs, maxIdleMs);
    const summaryIntervalMs = this.#options.summaryIntervalMs ?? DEFAULT_SUMMARY_INTERVAL_MS;
    if (!Number.isFinite(summaryIntervalMs) || summaryIntervalMs <= 0) {
      throw new RangeError('summaryIntervalMs must be a finite, positive number');
    }
    const overrides = this.#options.streamPollIntervalMs ?? {};
    for (const [id, ms] of Object.entries(overrides)) {
      if (!Number.isFinite(ms) || ms < 0) {
        throw new RangeError(`pollIntervalMs for ${id} must be a finite, non-negative number`);
      }
    }
    const jitter = this.#options.pollJitter ?? DEFAULT_POLL_JITTER;
    if (!Number.isFinite(jitter) || jitter < 0 || jitter >= 1) {
      throw new RangeError('pollJitter must be a fraction in [0, 1)');
    }
    const maxFailures = this.#options.maxConsecutiveFailures ?? 0;
    if (!Number.isInteger(maxFailures) || maxFailures < 0) {
      throw new RangeError('maxConsecutiveFailures must be a non-negative integer');
    }
    await this.#verifyNetworkPassphraseIfConfigured();
    let lastSummaryAt = this.#now();

    const eventType = this.#options.eventType ?? 'contract';
    const contractIds = this.#options.contractIds;

    interface PerContractStream {
      contractId: string;
      filter: EventFilter;
      key: string;
      cursor: string | undefined;
      startLedger: number | undefined;
      /** Bounded runs only: saw its short page, so it is never polled again. */
      done: boolean;
      /** Events indexed since the last summary line (#380). */
      eventsSinceSummary: number;
      /** Last ledger this stream advanced to, for the summary line. */
      lastLedger: number;
      /** Lag in ledgers behind the node's tip, for the summary line. */
      lagLedgers: number;
      /** This stream's own idle interval (#347) and its backoff ceiling. */
      baseIdleMs: number;
      maxIdleMs: number;
      /** Current idle wait: doubles on empty pages, resets on events. */
      idleMs: number;
      /** More history is pending (or nothing was read yet): poll without waiting. */
      immediate: boolean;
      /** Scheduler time at which an idle stream is next due. */
      nextPollAt: number;
      /** Last page was short. */
      caughtUp: boolean;
      consecutiveFailures: number;
      /** Stopped after `maxConsecutiveFailures` (#352); never polled again. */
      failed: boolean;
    }

    const schedule = (id: string) => {
      const base = overrides[id] ?? baseIdleMs;
      return {
        baseIdleMs: base,
        maxIdleMs: Math.max(base, maxIdleMs),
        idleMs: base,
        immediate: true,
        nextPollAt: 0,
        caughtUp: false,
        consecutiveFailures: 0,
        failed: false,
      };
    };
    const filterOpts = { eventType, topics: this.#options.topics };
    let streams: PerContractStream[] = contractIds.length > 0
      ? contractIds.map((id) => ({
          contractId: id,
          filter: buildFilters([id], this.#options.topics, eventType)[0]!,
          // A contract's saved position is keyed to that contract alone, so
          // adding or removing a sibling does not shift it (#142). The key
          // also covers the shared filters, so a changed --topic or --type
          // starts every contract on a fresh stream (#127). An explicit
          // cursorKey names the whole stream; the contract id is appended.
          key: this.#explicitCursorKey
            ? contractCursorKey(this.#key, id)
            : defaultCursorKey(this.#client.rpcUrl, [id], filterOpts),
          cursor: undefined as string | undefined,
          startLedger: undefined as number | undefined,
          done: false,
          eventsSinceSummary: 0,
          lastLedger: 0,
          lagLedgers: 0,
          ...schedule(id),
        }))
      : [{
          contractId: '*',
          filter: buildFilters([], this.#options.topics, eventType)[0]!,
          key: this.#key,
          cursor: undefined as string | undefined,
          startLedger: undefined as number | undefined,
          done: false,
          eventsSinceSummary: 0,
          lastLedger: 0,
          lagLedgers: 0,
          ...schedule('*'),
        }];

    this.#activeStreams.clear();
    for (const s of streams) this.#activeStreams.set(s.contractId, s);
    this.#streamsRef = streams;

    let anyNeedBackfill = false;
    // The last network tip observed before a restart (#382). Used for lag
    // until a fresh value arrives from the node.
    let persistedTip: number | undefined;
    for (const s of streams) {
      const saved = await this.#cursors.load(s.key);
      if (saved) {
        await this.#warnAboutRetentionGap(saved);
        this.#log(`resuming from cursor ${saved.cursor} (ledger ${saved.ledger}) [${s.contractId}]`);
        if (this.#options.fromNow) {
          this.#log(
            `--from-now ignored for [${s.contractId}]: stream already has a saved cursor (ledger ${saved.ledger})`,
          );
        }
        s.cursor = saved.cursor;
        if (saved.lastSeenTip !== undefined) {
          persistedTip = persistedTip === undefined
            ? saved.lastSeenTip
            : Math.max(persistedTip, saved.lastSeenTip);
        }
      } else {
        anyNeedBackfill = true;
      }
    }
    if (anyNeedBackfill) {
      const { latestLedger, oldestLedger } = await this.#client.retention();
      // --from-now: start streams with no cursor at the node's latest ledger
      // instead of backfilling from retention. `startLedger`, when also set,
      // wins — but the CLI rejects both together, so this is defence in depth
      // for a programmatic caller.
      const requested =
        this.#options.startLedger ?? (this.#options.fromNow ? latestLedger : oldestLedger);
      const startLedger = Math.min(Math.max(requested, oldestLedger), latestLedger);
      if (startLedger !== requested) {
        this.#log(
          `startLedger ${requested} is outside the node's retention window ` +
            `[${oldestLedger}, ${latestLedger}]; clamped to ${startLedger}`,
        );
      }
      for (const s of streams) {
        if (!s.cursor) s.startLedger = startLedger;
      }
    }

    // Factory children (#355). A child joins as one more per-contract stream,
    // keyed and filtered like the configured ones, resuming from its own
    // saved cursor or starting at the ledger its factory announced it in.
    // An unfiltered stream already sees every contract, so it follows nothing.
    const followed = new Set(streams.map((s) => s.contractId));
    const follow = async (child: FactoryChild): Promise<boolean> => {
      if (followed.has('*') || followed.has(child.contractId)) return false;
      followed.add(child.contractId);
      const key = this.#explicitCursorKey
        ? contractCursorKey(this.#key, child.contractId)
        : defaultCursorKey(this.#client.rpcUrl, [child.contractId], filterOpts);
      const saved = await this.#cursors.load(key);
      let start: number | undefined;
      if (!saved) {
        const { oldestLedger, latestLedger } = await this.#client.retention();
        start = Math.min(Math.max(child.ledger, oldestLedger), latestLedger);
      }
      // Spread from a sibling so any per-stream state a stream carries is present.
      streams.push({
        ...streams[0]!,
        contractId: child.contractId,
        filter: buildFilters([child.contractId], this.#options.topics, eventType)[0]!,
        key,
        cursor: saved?.cursor,
        startLedger: start,
        done: false,
      });
      return true;
    };
    if (this.#factories.length > 0) {
      for (const factory of this.#factories) {
        if (!followed.has('*') && !followed.has(factory.contractId)) {
          this.#log(`factory ${factory.contractId} is not among the indexed contracts, so its new contracts cannot be seen`);
        }
      }
      for (const child of await this.#factoryChildren.list()) {
        if (await follow(child)) this.#log(`following ${child.contractId}, deployed by factory ${child.factoryId} at ledger ${child.ledger}`);
      }
    }

    // At-least-once delivery means a crash mid-write replays the last batch.
    // Module 2 absorbs that with INSERT OR IGNORE, but every other consumer —
    // the NDJSON stdout path, for one — would emit the repeat. Drop repeats
    // here so "at least once" is not every consumer's problem to solve.
    // Sized for the largest page the stream may ask for, not the current one.
    const seen = new RecentIds((bounds?.max ?? pager.size) * RECENT_ID_WINDOW_PAGES);
    const stalledThresholdMs = this.#options.stalledThresholdMs ?? DEFAULT_STALLED_THRESHOLD_MS;
    let observedLatestLedger: number | undefined;
    let latestLedgerUnchangedSince: number | undefined;
    let stallReported = false;
    const endLedger = this.#options.endLedger;

    const queue = new BoundedQueue<EventBatch & { progress: PollerProgress }>(
      this.#queueDepth,
      (depth) => this.#metrics?.queueDepth(depth),
    );
    this.#metrics?.queueDepth(0);

    // Scheduler time. Advanced to at least the wall clock each round, and to
    // the end of every wait the poller asked for — so a stream falls due after
    // its interval even when `sleep` is a test fake that returns at once.
    let clock = this.#now();

    // Backfill/live mode tracking (#381): log once per transition.
    const liveLagThreshold = this.#options.liveLagThreshold ?? DEFAULT_LIVE_LAG_THRESHOLD;
    let streamMode: StreamMode | undefined;
    const noteMode = (lagLedgers: number): void => {
      const next: StreamMode = lagLedgers <= liveLagThreshold ? 'live' : 'backfill';
      if (next === streamMode) return;
      streamMode = next;
      if (next === 'live') {
        this.#log(`stream caught up to tip (lag ${lagLedgers} ledgers), entering live mode`);
      } else {
        this.#log(`stream fell behind tip (lag ${lagLedgers} ledgers), entering backfill mode`);
      }
      this.#metrics?.streamModeChanged(next);
    };

    // Protocol version tracking (#384).
    const versionCheckIntervalMs =
      this.#options.versionCheckIntervalMs ?? DEFAULT_VERSION_CHECK_INTERVAL_MS;
    let protocolVersion: number | null = null;
    let lastVersionCheckAt: number | undefined;
    const checkProtocolVersion = async (force: boolean): Promise<void> => {
      const now = this.#now();
      if (!force && lastVersionCheckAt !== undefined && now - lastVersionCheckAt < versionCheckIntervalMs) {
        return;
      }
      lastVersionCheckAt = now;
      try {
        if (!this.#client.getVersionInfo) return;
        const info = await this.#client.getVersionInfo();
        const version = info.protocolVersion;
        if (protocolVersion === null) {
          protocolVersion = version;
          this.#metrics?.setProtocolVersion(String(version));
          return;
        }
        if (version !== protocolVersion) {
          const previous = protocolVersion;
          protocolVersion = version;
          this.#log(
            `network protocol version changed from ${previous} to ${version}; ` +
              'event formats may have changed, check decoding.',
          );
          this.#metrics?.setProtocolVersion(String(version));
        }
      } catch (error) {
        this.#log(
          `could not read the node's protocol version: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };
    await checkProtocolVersion(true);

    // Until the first poll completes, lag is computed from the persisted tip
    // and flagged stale (#382).
    let latestLedgerStale = persistedTip !== undefined;
    if (persistedTip !== undefined) this.#metrics?.setLastSeenTip(persistedTip, true);

    while (!this.#signal?.aborted) {
      // Apply a SIGHUP contract reload at the poll boundary (#369).
      if (this.#reloadPending) {
        // Streams added by the reload start with a fresh schedule and counters.
        streams = (await this.#applyPendingReload(streams)).map((s) =>
          'baseIdleMs' in s
            ? (s as PerContractStream)
            : { ...s, eventsSinceSummary: 0, lastLedger: 0, lagLedgers: 0, ...schedule(s.contractId) },
        );
        this.#streamsRef = streams;
      }
      // A bounded stream that already saw its short page is done: it is not
      // asked for another page, so a sibling's backfill does not make it
      // re-read anything (#142). A failed stream (#352) is never asked again.
      const active = streams.filter((s) => !s.done && !s.failed);
      if (active.length === 0) {
        const failed = streams.filter((s) => s.failed);
        if (failed.length === 0) return;
        throw new Error(
          `every stream has stopped after repeated failures: ${failed.map((s) => s.contractId).join(', ')}`,
        );
      }

      // Each stream runs on its own schedule (#347): one with history pending
      // polls again at once, an idle one waits out its own jittered interval.
      // Only when nothing is pending does the poller wait, and then only until
      // the next stream is due.
      // `clock` is the time the schedule was set at (after the last round's
      // requests), so a wait is exactly the interval asked for — not shortened
      // by however long this bookkeeping took.
      if (!active.some((s) => s.immediate)) {
        const nextDue = Math.min(...active.map((s) => s.nextPollAt));
        await this.#sleep(Math.max(0, nextDue - clock));
        if (this.#signal?.aborted) return;
        clock = Math.max(nextDue, this.#now());
      }
      const due = active.filter((s) => s.immediate || s.nextPollAt <= clock);

      // Fixed for this round of requests: `pager.size` may change once it is measured.
      const pageSize = pager.size;
      // Read the client once per page so a swap between pages (#368) applies
      // to every request in this round, while in-flight work is unaffected.
      const client = this.#client;
      const requestedAt = this.#now();
      // Settled one by one, not with Promise.all: one stream's failure must
      // not discard its siblings' pages, nor stop them (#352).
      const outcomes = await Promise.all(due.map(async (s) => {
        const args: GetEventsArgs & { fallbackLedger?: number } = {
          filters: [s.filter],
          limit: pageSize,
          ...(endLedger !== undefined ? { endLedger } : {}),
          ...(s.cursor
            ? { cursor: s.cursor, ...(s.startLedger !== undefined ? { fallbackLedger: s.startLedger } : {}) }
            : { startLedger: s.startLedger! }),
        };
        try {
          return { stream: s, batch: await client.getEvents(args) };
        } catch (error) {
          return { stream: s, error };
        }
      }));
      clock = Math.max(clock, this.#now());
      const idleUntil = (s: PerContractStream) => clock + jitteredInterval(s.idleMs, jitter, this.#random);

      const results: Array<{ stream: PerContractStream; batch: EventBatch }> = [];
      let exhausted = false;
      for (const outcome of outcomes) {
        const s = outcome.stream;
        if (!('error' in outcome)) {
          results.push(outcome);
          continue;
        }
        const { error } = outcome;
        if (isCursorOutOfRange(error) && s.cursor) {
          // Not a failure of the stream: the node forgot its position (#345).
          yield* this.#recoverPastRetention(s, pageSize, seen);
          s.immediate = true;
          continue;
        }
        if (error instanceof RetryExhaustedError) {
          exhausted = true;
          this.#log(`RPC unavailable after ${error.attempts} attempts: ${error.message}`);
        } else if (maxFailures === 0) {
          // Without a failure limit, an unexpected error is fatal, as it has
          // always been: retrying a request the node rejects outright would
          // just repeat the rejection.
          throw error;
        } else {
          this.#log(`poll failed [${s.contractId}]: ${errorMessage(error)}`);
        }
        s.consecutiveFailures++;
        s.immediate = false;
        s.nextPollAt = idleUntil(s);
        if (maxFailures > 0 && s.consecutiveFailures >= maxFailures) {
          await this.#failStream(s.key, s.contractId, s.consecutiveFailures, maxFailures, error);
          s.failed = true;
        }
      }
      if (exhausted) {
        // Retries exhausted is how a request too large for the node to answer
        // in time surfaces, so the next one asks for less.
        pager.recordFailure();
        if (pager.size !== pageSize) this.#log(`page size ${pageSize} -> ${pager.size} after a failed request`);
        this.#metrics?.rpcExhausted();
      }
      if (results.length === 0) continue;

      pager.recordPage(results.reduce((n, r) => n + r.batch.events.length, 0), this.#now() - requestedAt);
      if (pager.size !== pageSize) this.#log(`page size ${pageSize} -> ${pager.size}`);

      this.#metrics?.pageFetched();

      const allEvents: RawEvent[] = [];
      let latestLedger = 0;
      let oldestLedger = Number.POSITIVE_INFINITY;
      for (const r of results) {
        for (const e of r.batch.events) allEvents.push(e);
        latestLedger = Math.max(latestLedger, r.batch.latestLedger);
        oldestLedger = Math.min(oldestLedger, r.batch.oldestLedger);
      }
      allEvents.sort(compareRawEvents);
      if (oldestLedger === Number.POSITIVE_INFINITY) oldestLedger = 0;

      // A fresh tip arrived: the persisted value is no longer stale (#382).
      if (latestLedgerStale) {
        latestLedgerStale = false;
        this.#metrics?.setLastSeenTip(latestLedger, false);
      }

      await checkProtocolVersion(false);

      const now = this.#now();
      if (observedLatestLedger === undefined || latestLedger !== observedLatestLedger) {
        observedLatestLedger = latestLedger;
        latestLedgerUnchangedSince = now;
        stallReported = false;
        this.#metrics?.rpcStalled(false);
      } else if (
        !stallReported &&
        latestLedgerUnchangedSince !== undefined &&
        now - latestLedgerUnchangedSince >= stalledThresholdMs
      ) {
        const stalledSeconds = Math.floor((now - latestLedgerUnchangedSince) / 1000);
        this.#log(
          `RPC latest ledger has not advanced beyond ${latestLedger} for ${stalledSeconds}s; ` +
            'the node may be stalled.',
        );
        this.#metrics?.rpcStalled(true);
        stallReported = true;
      }

      // A short page marks a bounded stream finished; it drops out of the
      // next round entirely. Unbounded streams never mark themselves done.
      for (const r of results) {
        r.stream.caughtUp = r.batch.events.length < pageSize;
        if (endLedger !== undefined && r.stream.caughtUp) r.stream.done = true;
      }
      // Caught up means every live stream's latest page was short, not only
      // the ones polled this round: an idle stream keeps its last answer.
      const caughtUp = streams.every((s) => s.failed || s.caughtUp);
      const fresh = allEvents.filter((event) => seen.add(event.id));
      this.#countDuplicates(allEvents, fresh);
      const lastLedger = allEvents.at(-1)?.ledger ?? 0;

      if (!caughtUp && pageSize >= MAX_PAGE_SIZE) {
        this.#log(
          `page hit the RPC ceiling of ${MAX_PAGE_SIZE} events at ledger ${lastLedger}; ` +
            'this ledger range emits more events than one request can return. ' +
            'Progress is still correct — the cursor advances — but consider a narrower contract filter.',
        );
      }

      // A bounded run finishes when every stream saw its short page — done
      // streams count because their last page was short by definition.
      const reachedEndLedger = endLedger !== undefined && streams.every((s) => s.done || s.failed);

      // #364: the page handler runs before any cursor moves. If it fails, every
      // stream stays on this page's starting cursor and the page is fetched
      // again; its ids leave the dedupe window first, or the retry would drop
      // them as repeats and the page would never be stored.
      if (fresh.length > 0 && this.#pageRetry) {
        const handled = await this.#pageRetry.handle(
          { events: fresh, cursor: results[0]?.batch.cursor ?? '', latestLedger, oldestLedger },
          fresh[0]!.ledger,
        );
        if (!handled) {
          for (const event of fresh) seen.forget(event.id);
          for (const r of results) r.stream.done = false;
          continue;
        }
      }

      const progressLedger = lastLedger || latestLedger;
      noteMode(Math.max(0, latestLedger - progressLedger));

      if (fresh.length > 0) {
        const firstCursor = results[0]?.batch.cursor ?? '';
        // Bound the batch by bytes as well as count (#370). Each chunk is
        // enqueued on the bounded queue (#371), which waits when the store is
        // behind instead of buffering without limit.
        const chunks = batchByBytes(fresh, pageSize, this.#maxBatchBytes);
        for (const chunk of chunks) {
          const batch: EventBatch & { progress: PollerProgress } = {
            events: chunk,
            cursor: firstCursor,
            latestLedger,
            oldestLedger,
            progress: {
              cursor: firstCursor,
              ledger: chunk.at(-1)?.ledger ?? lastLedger,
              latestLedger,
              caughtUp,
              reachedEndLedger,
              ...ingestionLag(
                chunk.at(-1)?.ledger ?? lastLedger,
                latestLedger,
                chunk.at(-1)?.ledgerClosedAt,
                this.#now(),
              ),
            },
          };
          await queue.enqueue(batch);
          yield batch;
        }
      }

      // Remember new factory children before the cursors move past their
      // announcements (#355): a crash in between replays the announcement.
      for (const event of this.#factories.length > 0 ? fresh : []) {
        for (const factory of this.#factories) {
          const contractId = childFromEvent(event, factory);
          if (!contractId) continue;
          const child: FactoryChild = { contractId, factoryId: factory.contractId, ledger: event.ledger, eventId: event.id };
          if (!(await follow(child))) continue;
          await this.#factoryChildren.add(child);
          this.#log(`following ${contractId}, deployed by factory ${factory.contractId} at ledger ${event.ledger}`);
        }
      }

      for (const r of results) {
        const streamLedger = r.batch.events.at(-1)?.ledger ?? r.batch.latestLedger;
        await this.#cursors.save(r.stream.key, {
          cursor: r.batch.cursor,
          ledger: streamLedger,
          updatedAt: new Date().toISOString(),
          retention: { latestLedger: r.batch.latestLedger, oldestLedger: r.batch.oldestLedger },
          lastSeenTip: r.batch.latestLedger,
        });
        r.stream.cursor = r.batch.cursor;
        r.stream.startLedger = undefined;
        r.stream.consecutiveFailures = 0;
        // Idle backoff per stream: events reset it, a short page schedules the
        // next poll after it, and an empty one doubles it up to the ceiling.
        const eventCount = r.batch.events.length;
        if (eventCount > 0) r.stream.idleMs = r.stream.baseIdleMs;
        if (r.stream.caughtUp) {
          r.stream.immediate = false;
          r.stream.nextPollAt = idleUntil(r.stream);
          if (eventCount === 0) {
            r.stream.idleMs = Math.min(r.stream.maxIdleMs, Math.max(r.stream.baseIdleMs, r.stream.idleMs * 2));
          }
        } else {
          r.stream.immediate = true;
        }
        r.stream.lastLedger = streamLedger;
        r.stream.lagLedgers = Math.max(0, r.batch.latestLedger - streamLedger);
        r.stream.eventsSinceSummary += r.batch.events.length;
      }

      if (this.#metrics) {
        const perContract = new Map<string, number>();
        for (const e of fresh) perContract.set(e.contractId, (perContract.get(e.contractId) ?? 0) + 1);
        for (const [id, n] of perContract) this.#metrics.eventsIngested(n, id);
      }
      this.#metrics?.progress(progressLedger, latestLedger);

      // Every completed poll reports, even when it yielded nothing: a quiet
      // contract must still look alive to whoever watches the heartbeat (#207).
      if (this.#onPoll) {
        const report: PollerPollProgress = {
          cursor: results[0]?.batch.cursor ?? '',
          ledger: progressLedger,
          latestLedger,
          caughtUp,
          reachedEndLedger,
          ...ingestionLag(progressLedger, latestLedger, allEvents.at(-1)?.ledgerClosedAt, this.#now()),
          latestLedgerStale: false,
          protocolVersion,
          cursorKey: this.#key,
          contractId: streams.length === 1 ? streams[0]!.contractId : '*',
          eventCount: fresh.length,
        };
        try {
          this.#onPoll(report);
        } catch (error) {
          this.#log(`onPoll callback failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      // Periodic heartbeat (#380): one line per stream, even when quiet, so
      // operators can tell indexing is alive without turning on debug logs.
      const summaryNow = this.#now();
      if (summaryNow - lastSummaryAt >= summaryIntervalMs) {
        for (const s of streams) {
          this.#log(
            `summary [${s.contractId}] events=${s.eventsSinceSummary} ` +
              `ledger=${s.lastLedger} lag=${s.lagLedgers}`,
          );
          s.eventsSinceSummary = 0;
        }
        lastSummaryAt = summaryNow;
      }

      if (reachedEndLedger) {
        if (streams.some((s) => s.failed)) {
          throw new Error(
            `bounded run incomplete: stopped after repeated failures: ` +
              streams.filter((s) => s.failed).map((s) => s.contractId).join(', '),
          );
        }
        return;
      }

      // At the tip, and the tip has moved since the last look: re-read the
      // newest ledgers and make the stored rows match (#3). Once per new tip,
      // not once per idle poll, so a quiet node costs nothing extra.
      if (
        caughtUp &&
        this.#reorgStore &&
        reorgDepth > 0 &&
        endLedger === undefined &&
        latestLedger !== lastReorgCheckTip
      ) {
        lastReorgCheckTip = latestLedger;
        await this.#checkReorg(
          streams.filter((s) => !s.failed).map((s) => s.filter),
          latestLedger,
          oldestLedger,
          reorgDepth,
          pageSize,
        );
      }

    }
  }

  /**
   * A saved cursor fell out of the node's retention window (#345).
   *
   * Logs the ledgers that went missing, reports them as a gap, reads them from
   * the archive when one is configured, and restarts the stream at the oldest
   * ledger the node still has. The gap is reported before the backfill starts,
   * so a crash mid-backfill still leaves it on record.
   */
  async *#recoverPastRetention(
    s: { contractId: string; key: string; filter: EventFilter; cursor: string | undefined; startLedger: number | undefined },
    pageSize: number,
    seen: RecentIds,
  ): AsyncGenerator<EventBatch & { progress: PollerProgress }> {
    // Read before clearing: the saved ledger is where the gap starts.
    const saved = await this.#cursors.load(s.key);
    const { latestLedger, oldestLedger } = await this.#client.retention();
    const fromLedger = saved && saved.ledger > 0 ? saved.ledger + 1 : undefined;
    const toLedger = oldestLedger - 1;
    const hasGap = fromLedger !== undefined && fromLedger <= toLedger;
    this.#log(
      `stored cursor is outside the retention window; restarting at ledger ${oldestLedger}. ` +
        (hasGap
          ? `Ledgers ${fromLedger}..${toLedger} are missing from this stream [${s.contractId}] and are recorded as a gap` +
            (this.#archive ? '; backfilling them from the archive.' : '; configure an archive to backfill them.')
          : 'Events between the old cursor and that ledger are unrecoverable from this node.'),
    );
    await this.#cursors.clear(s.key);
    this.#metrics?.cursorRestarted();
    s.cursor = undefined;
    s.startLedger = oldestLedger;
    if (!hasGap) return;

    const gap: IngestGap = {
      cursorKey: s.key,
      contractId: s.contractId,
      fromLedger,
      toLedger,
      detectedAt: new Date(this.#now()).toISOString(),
      backfilled: false,
    };
    await this.#reportGap(gap);
    if (!this.#archive) return;

    try {
      for (let start = fromLedger; start <= toLedger; start += ARCHIVE_BACKFILL_WINDOW_LEDGERS) {
        const end = Math.min(toLedger, start + ARCHIVE_BACKFILL_WINDOW_LEDGERS - 1);
        // No page limit inside a window: a limit would cut a busy window short
        // with nothing to resume it from, and the gap would quietly stay open.
        const batch = await this.#archive.getEvents({
          startLedger: start,
          endLedger: end,
          filters: [s.filter],
          limit: Number.MAX_SAFE_INTEGER,
        });
        const events = batch.events.filter((e) => e.ledger >= start && e.ledger <= end).sort(compareRawEvents);
        const fresh = events.filter((e) => seen.add(e.id));
        if (fresh.length === 0) continue;
        const ledger = fresh.at(-1)!.ledger;
        yield {
          events: fresh,
          cursor: '',
          latestLedger,
          oldestLedger,
          progress: {
            cursor: '',
            ledger,
            latestLedger,
            caughtUp: false,
            reachedEndLedger: false,
            ...ingestionLag(ledger, latestLedger, fresh.at(-1)?.ledgerClosedAt, this.#now()),
            latestLedgerStale: false,
            protocolVersion: null,
          },
        };
      }
    } catch (error) {
      this.#log(
        `archive backfill of ledgers ${fromLedger}..${toLedger} [${s.contractId}] failed: ${errorMessage(error)}; ` +
          'the gap stays open.',
      );
      return;
    }
    this.#log(`archive backfill of ledgers ${fromLedger}..${toLedger} [${s.contractId}] complete`);
    await this.#reportGap({ ...gap, backfilled: true });
  }

  async #reportGap(gap: IngestGap): Promise<void> {
    try {
      await this.#onGap?.(gap);
    } catch (error) {
      this.#log(`could not record the gap ${gap.fromLedger}..${gap.toLedger}: ${errorMessage(error)}`);
    }
  }

  async #failStream(
    key: string,
    contractId: string,
    consecutiveFailures: number,
    maxFailures: number,
    error: unknown,
  ): Promise<void> {
    const message = errorMessage(error);
    this.#log(
      `stream [${contractId}] stopped after ${consecutiveFailures} consecutive failed polls ` +
        `(maxConsecutiveFailures ${maxFailures}); last error: ${message}. Other streams carry on.`,
    );
    try {
      await this.#onStreamFailed?.({
        cursorKey: key,
        contractId,
        consecutiveFailures,
        error: message,
        failedAt: new Date(this.#now()).toISOString(),
      });
    } catch (callbackError) {
      this.#log(`onStreamFailed callback failed: ${errorMessage(callbackError)}`);
    }
  }

  /**
   * Re-reads the last `depth` ledgers worth of events and reports the
   * difference to the store, so a chain re-org rewrites rows that no longer
   * match the node's view of history.
   *
   * Each contract stream has its own filter, so the truth page is fetched once
   * per stream; the store's window covers the whole contract set, and the
   * merged truth is what it is compared against.
   *
   * Never fatal: a failed check is logged and the stream carries on, because
   * an RPC blip during a reorg check must not stop indexing. The next new tip
   * checks the window again.
   */
  async #checkReorg(
    streamFilters: EventFilter[],
    tip: number,
    oldestLedger: number,
    depth: number,
    limit: number,
  ): Promise<void> {
    const store = this.#reorgStore;
    if (!store) return;
    const fromLedger = Math.max(oldestLedger, tip - depth + 1);
    try {
      const client = this.#client;
      const truth: RawEvent[] = [];
      for (const filter of streamFilters) {
        let page = await client.getEvents({ filters: [filter], startLedger: fromLedger, limit });
        for (;;) {
          // The tip may have moved while paging; ledgers past it are the main
          // stream's business, and are not stored yet to compare against.
          truth.push(...page.events.filter((e) => e.ledger <= tip));
          const last = page.events.at(-1);
          if (page.events.length < limit || !last || last.ledger > tip) break;
          page = await client.getEvents({ filters: [filter], cursor: page.cursor, limit });
        }
      }
      const stored = await store.eventsInLedgers(fromLedger, tip);
      const diff = diffLedgerWindow({ fromLedger, toLedger: tip }, stored, truth);
      if (isEmptyDiff(diff)) return;
      this.#log(describeReorg(diff));
      await store.applyReorg(diff);
    } catch (error) {
      this.#log(`reorg check for ledgers ${fromLedger}..${tip} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function assertIdlePollingIntervals(baseMs: number, maxMs: number): void {
  if (!Number.isFinite(baseMs) || baseMs < 0) {
    throw new RangeError('pollIntervalMs must be a finite, non-negative number');
  }
  if (!Number.isFinite(maxMs) || maxMs < baseMs) {
    throw new RangeError('maxPollIntervalMs must be a finite number at least as large as pollIntervalMs');
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeHost(url: string): string {
  try {
    return new URL(url).host.replace(/[^A-Za-z0-9._-]/g, '_');
  } catch {
    return 'rpc';
  }
}

/** FNV-1a, 8 hex chars — the same digest earlier releases used for cursor keys. */
function shortHash(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

const JSONRPC_INVALID_REQUEST = -32600;

function isCursorOutOfRange(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  if (typeof code === 'number' && code !== JSONRPC_INVALID_REQUEST) return false;

  const message = error instanceof Error ? error.message : String(error);

  const aboutPosition = /\b(cursor|start\s*_?ledger)\b/i.test(message);
  const outOfRange =
    /\bmust be (?:between|within|greater|newer|at least)\b/i.test(message) ||
    /\b(?:is |was )?(?:before|older than|outside)\b.*\boldest\b/i.test(message) ||
    /\bledger range\b/i.test(message) ||
    /\bout(?:side)? of range\b/i.test(message) ||
    /\bno longer (?:available|retained|in the retention window)\b/i.test(message);

  return aboutPosition && outOfRange;
}

const RECENT_ID_WINDOW_PAGES = 3;

class RecentIds {
  readonly #capacity: number;
  readonly #ids = new Map<string, true>();

  constructor(capacity: number) {
    this.#capacity = Math.max(1, capacity);
  }

  /** Lets `id` through again: its page is being fetched again after a failure (#364). */
  forget(id: string): void {
    this.#ids.delete(id);
  }

  add(id: string): boolean {
    if (this.#ids.has(id)) return false;
    this.#ids.set(id, true);
    if (this.#ids.size > this.#capacity) {
      const oldest = this.#ids.keys().next();
      if (!oldest.done) this.#ids.delete(oldest.value);
    }
    return true;
  }

  get size(): number {
    return this.#ids.size;
  }
}