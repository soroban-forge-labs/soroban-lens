import {
  EventPoller, FailoverRpcClient, StellarArchiveSource, buildFilters, describeClockSkew, IngestMetrics,
  startMetricsServer, closeMetricsServer, parseMetricsPort, DEFAULT_POLL_JITTER,
} from '@soroban-lens/ingest';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  CursorStore, CursorState, IngestGap, PollerOptions, ReorgDiff, ReorgStore, StoredEventRef, StreamFailure,
} from '@soroban-lens/ingest';
import { SqliteEventStore, MAX_QUERY_LIMIT } from '@soroban-lens/store';
import type { EventStore } from '@soroban-lens/store';
import type { LensConfig, RetentionPolicy } from './config.js';
import { FileFactoryChildStore, parseFactorySpecs } from '@soroban-lens/ingest';
import { SpecFetcher, rpcSpecSource } from './specs.js';
import { parseLogLevel, parseMaxRequestsPerSecond } from '@soroban-lens/ingest';

/**
 * Adapts the `EventStore` to Module 1's `CursorStore` interface, so resume
 * state lives in the same database as the events.
 *
 * One file to back up, one file to delete when starting over, and the API can
 * report indexer lag from `/status` without reading Module 1's cursor files.
 */
export class StoreBackedCursors implements CursorStore {
  readonly #store: EventStore;
  constructor(store: EventStore) {
    this.#store = store;
  }
  async load(key: string): Promise<CursorState | null> {
    const state = await this.#store.loadStreamState(key);
    // An empty cursor is the tombstone `clear()` leaves behind, and it means
    // "no position", not "position is the empty string". Returning it as a
    // valid state would leave the poller with neither a cursor nor a start
    // ledger on the next restart. FileCursorStore guards this the same way.
    if (!state || state.cursor === '') return null;
    return { cursor: state.cursor, ledger: state.ledger, updatedAt: state.updatedAt };
  }
  async save(key: string, state: CursorState): Promise<void> {
    const { retention, ...position } = state;
    await this.#store.saveStreamState({
      key,
      ...position,
      // The RPC's tip and when it was seen, so /status can report lag (#181).
      ...(retention ? { latestLedger: retention.latestLedger, latestLedgerSeenAt: state.updatedAt } : {}),
    });
  }
  async clear(key: string): Promise<void> {
    await this.#store.saveStreamState({ key, cursor: '', ledger: 0, updatedAt: new Date().toISOString() });
  }
}

/** Wraps a `CursorStore` for `--dry-run` (#360): reads the real position, never writes. */
export class DryRunCursorStore implements CursorStore {
  readonly #inner: CursorStore;
  constructor(inner: CursorStore) {
    this.#inner = inner;
  }
  /**
   * Delegate load: a dry run must resume from the real saved position, which
   * is the whole point of "check a new filter against the live RPC".
   */
  async load(key: string): Promise<CursorState | null> {
    return this.#inner.load(key);
  }
  /** No-op: the poller still calls save()/clear() after every page, and
   * dry-run swallows them so cursors are left exactly as they were (#360). */
  async save(): Promise<void> {}
  async clear(): Promise<void> {}
}

/**
 * Persists a retention gap (#345), so `lens doctor` can report it once the
 * log line that announced it is long gone.
 */
export async function recordGap(store: EventStore, gap: IngestGap): Promise<void> {
  await store.recordIngestGap({
    streamKey: gap.cursorKey,
    contractId: gap.contractId,
    fromLedger: gap.fromLedger,
    toLedger: gap.toLedger,
    detectedAt: gap.detectedAt,
    backfilled: gap.backfilled,
  });
}

/**
 * Marks a stream failed on its saved state (#352), keeping its position, so
 * `/status` reports it as failed with the error that stopped it. The next
 * save of the stream's position — after a restart — clears the mark.
 */
export async function markStreamFailed(store: EventStore, failure: StreamFailure): Promise<void> {
  const saved = await store.loadStreamState(failure.cursorKey);
  await store.saveStreamState({
    ...(saved ?? { key: failure.cursorKey, cursor: '', ledger: 0, updatedAt: failure.failedAt }),
    failedAt: failure.failedAt,
    lastError: failure.error,
  });
}

/**
 * Adapts the `EventStore` to Module 1's `ReorgStore` (#3): the poller reads
 * back what was stored for its newest ledgers, and hands over repairs.
 */
export class StoreBackedReorgs implements ReorgStore {
  readonly #store: EventStore;
  readonly #contracts: Set<string> | null;
  constructor(store: EventStore, contractIds: string[]) {
    this.#store = store;
    // Only this stream's contracts: rows another configuration indexed into
    // the same database are not this poller's to judge.
    this.#contracts = contractIds.length > 0 ? new Set(contractIds) : null;
  }

  async eventsInLedgers(fromLedger: number, toLedger: number): Promise<StoredEventRef[]> {
    const out: StoredEventRef[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.#store.queryEvents({
        fromLedger,
        toLedger,
        order: 'asc',
        limit: MAX_QUERY_LIMIT,
        skipTotal: true,
        ...(cursor ? { cursor } : {}),
      });
      for (const e of page.events) {
        if (this.#contracts && !this.#contracts.has(e.contractId)) continue;
        out.push({
          id: e.id,
          ledger: e.ledger,
          txHash: e.txHash,
          inSuccessfulContractCall: e.inSuccessfulContractCall,
          topicsXdr: e.topicsXdr,
          valueXdr: e.valueXdr,
        });
      }
      if (!page.nextCursor) return out;
      cursor = page.nextCursor;
    }
  }

  async applyReorg(diff: ReorgDiff): Promise<void> {
    // Delete before insert: insertEvents is idempotent on id, so a changed row
    // has to go before its corrected version can land.
    await this.#store.deleteEvents([...diff.removed, ...diff.changed.map((e) => e.id)]);
    await this.#store.insertEvents([...diff.added, ...diff.changed]);
  }
}

export interface IndexerOptions {
  config: LensConfig;
  signal?: AbortSignal;
  log?: (message: string) => void;
  /** Stop after this many events. Used by `--once` and by tests. */
  maxEvents?: number;
  /** Stop as soon as the stream reaches the network tip. */
  stopWhenCaughtUp?: boolean;
  /**
   * Fetch and decode as normal, print a per-page summary, and write nothing:
   * no events, no stream-state cursor, no contract specs, no heartbeat (#360).
   * Cursors are *read* (so the run resumes from the real position) but never
   * advanced; the store is opened writable so the schema exists, but no
   * insertEvents / saveStreamState call is made.
   */
  dryRun?: boolean;
  /**
   * Re-reads RPC URLs and headers from config/environment. Called on SIGHUP so
   * rotated provider keys take effect without a restart (#368).
   */
  reloadRpc?: () => { rpcUrls: string[]; rpcHeaders: Record<string, string> };
}

/**
 * Stable hash of a contract id, used to assign streams to shards (#365).
 * FNV-1a 32-bit: deterministic across processes and platforms, unlike
 * `String.prototype.hashCode` or object iteration order.
 */
export function stableHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** True when `contractId` belongs to shard `index` of `total` (#365). */
export function isInShard(contractId: string, index: number, total: number): boolean {
  return stableHash(contractId) % total === index;
}

/**
 * Filters a contract list down to one shard. Every contract lands in exactly
 * one shard, so running M processes covers the full set with no overlap.
 */
export function shardContracts(contractIds: string[], index: number, total: number): string[] {
  return contractIds.filter((id) => isInShard(id, index, total));
}

/**
 * Path of the exclusive lock file guarding a SQLite database (#367).
 */
export function sqliteLockPath(dbPath: string): string {
  return `${dbPath}.lock`;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Takes an exclusive lock file next to the SQLite database (#367). Throws with
 * a clear message when another live indexer holds it; a lock left behind by a
 * dead process is cleaned up and taken over.
 */
export function acquireSqliteLock(dbPath: string): () => void {
  const lockPath = sqliteLockPath(dbPath);
  const payload = JSON.stringify({ pid: process.pid, at: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockPath, payload, { flag: 'wx' });
      return () => {
        try {
          unlinkSync(lockPath);
        } catch {
          // Already gone; nothing to clean up.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let holderPid = NaN;
      try {
        holderPid = Number(JSON.parse(readFileSync(lockPath, 'utf8')).pid);
      } catch {
        // Unreadable or half-written lock: treat as stale.
      }
      if (isProcessAlive(holderPid)) {
        throw new Error(
          `another indexer (pid ${holderPid}) is already using ${dbPath} ` +
            `(lock file ${lockPath}). Stop it first, or use a different --db path.`,
        );
      }
      // Stale lock from a dead process: remove it and retry once.
      try {
        unlinkSync(lockPath);
      } catch {
        // Someone else cleaned it up first; the retry will tell us.
      }
    }
  }
  throw new Error(`could not acquire lock file ${lockPath} for ${dbPath}`);
}

/**
 * Advisory lock key for a shard on Postgres (#366). Derived from the shard
 * index so every process agrees on the key without coordination.
 */
export function advisoryLockKey(shardIndex: number | undefined): number {
  const seed = shardIndex === undefined ? 'lens-indexer' : `lens-indexer-shard-${shardIndex}`;
  // Postgres advisory locks take a signed 32-bit int; keep the hash in range.
  return stableHash(seed) & 0x7fffffff;
}

export interface IndexerResult {
  inserted: number;
  seen: number;
  lastLedger: number;
}

export interface AppliedRetentionPolicy {
  contractId: string | undefined;
  policy: RetentionPolicy;
  removed: number;
}

/**
 * Apply retention policies. Per-contract policies override the global policy for
 * that contract; the global policy (when present) is applied to the rest of the
 * store. Returns the per-policy removal counts.
 */
export async function applyRetentionPolicies(
  store: EventStore,
  policies: Array<{ id?: string; contractId?: string; retention?: RetentionPolicy }>,
  global?: RetentionPolicy,
): Promise<AppliedRetentionPolicy[]> {
  const results: AppliedRetentionPolicy[] = [];
  const seen = new Set<string>();
  const idOf = (e: { id?: string; contractId?: string }) => e.contractId ?? e.id ?? '';

  for (const entry of policies) {
    const contractId = idOf(entry);
    if (!contractId || !entry.retention) continue;
    const policy = entry.retention;
    if (policy.olderThanDays === undefined && policy.beforeLedger === undefined) continue;
    seen.add(contractId);
    const removed = await store.prune({
      contractId,
      ...(policy.beforeLedger !== undefined ? { beforeLedger: policy.beforeLedger } : {}),
      ...(policy.olderThanDays !== undefined ? { olderThanDays: policy.olderThanDays } : {}),
    });
    results.push({ contractId, policy, removed });
  }

  if (global && (global.olderThanDays !== undefined || global.beforeLedger !== undefined)) {
    if (seen.size === 0 && policies.length === 0) {
      // No configured contracts / no overrides: apply globally.
      const removed = await store.prune({
        ...(global.beforeLedger !== undefined ? { beforeLedger: global.beforeLedger } : {}),
        ...(global.olderThanDays !== undefined ? { olderThanDays: global.olderThanDays } : {}),
      });
      results.push({ contractId: undefined, policy: global, removed });
    } else {
      // Apply global policy to configured contracts that don't have an override.
      for (const entry of policies) {
        const contractId = idOf(entry);
        if (!contractId || seen.has(contractId)) continue;
        const removed = await store.prune({
          contractId,
          ...(global.beforeLedger !== undefined ? { beforeLedger: global.beforeLedger } : {}),
          ...(global.olderThanDays !== undefined ? { olderThanDays: global.olderThanDays } : {}),
        });
        results.push({ contractId, policy: global, removed });
      }
      // If there are no configured contract entries at all but overrides existed
      // (unlikely), fall back to global prune for the rest.
      if (policies.length === 0) {
        const removed = await store.prune({
          ...(global.beforeLedger !== undefined ? { beforeLedger: global.beforeLedger } : {}),
          ...(global.olderThanDays !== undefined ? { olderThanDays: global.olderThanDays } : {}),
        });
        results.push({ contractId: undefined, policy: global, removed });
      }
    }
  }

  return results;
}

/**
 * Formats a duration in seconds as a short human-readable ETA ("45s", "3m 20s",
 * "1h 5m"). Negative or non-finite values mean "unknown".
 */
export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return 'unknown';
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  if (minutes < 60) return secs > 0 ? `${minutes}m ${secs}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

/**
 * Backfill progress for a stream with a known end ledger (#376).
 *
 * `percent` is clamped to 0..100. `etaSeconds` is derived from the recent
 * throughput (ledgers per second) between the previous sample and this one;
 * it is `null` when there is no usable throughput yet or nothing is left.
 */
export interface BackfillProgress {
  current: number;
  end: number;
  percent: number;
  etaSeconds: number | null;
}

/**
 * Computes backfill progress and an ETA from recent throughput.
 *
 * `previous` is the last sample (ledger + timestamp in ms). When it is absent,
 * or no time has elapsed, or the ledger has not advanced, the ETA is unknown.
 */
export function computeBackfillProgress(
  current: number,
  end: number,
  previous: { ledger: number; atMs: number } | null,
  nowMs: number,
): BackfillProgress {
  const span = end - (previous ? previous.ledger : current);
  const percent = end > 0 ? Math.min(100, Math.max(0, (current / end) * 100)) : 100;
  const remaining = Math.max(0, end - current);
  let etaSeconds: number | null = null;
  if (previous && remaining > 0) {
    const elapsedSeconds = (nowMs - previous.atMs) / 1000;
    const advanced = current - previous.ledger;
    if (elapsedSeconds > 0 && advanced > 0) {
      const ledgersPerSecond = advanced / elapsedSeconds;
      etaSeconds = remaining / ledgersPerSecond;
    }
  } else if (remaining === 0) {
    etaSeconds = 0;
  }
  void span;
  return { current, end, percent, etaSeconds };
}

/**
 * Returns the current on-disk size of the database file plus its WAL, in
 * bytes. Missing files count as zero so a fresh database does not throw.
 */
export function databaseSizeBytes(dbPath: string): number {
  const sizeOf = (path: string): number => {
    try {
      return existsSync(path) ? statSync(path).size : 0;
    } catch {
      return 0;
    }
  };
  return sizeOf(dbPath) + sizeOf(`${dbPath}-wal`);
}

/**
 * Path of the heartbeat file for one stream. Keyed by the stream/cursor key so
 * two indexers on one machine never overwrite each other's heartbeat (#207).
 */
export function heartbeatPath(streamKey: string): string {
  const hash = createHash('sha256').update(streamKey).digest('hex').slice(0, 16);
  return join(tmpdir(), `lens-heartbeat-${hash}.json`);
}

/**
 * Writes the heartbeat file for a stream. Called on every completed poll, not
 * every yielded batch, so a quiet contract at the tip stays healthy (#207).
 */
export function writeHeartbeat(streamKey: string, ledger: number, latestLedger: number): void {
  try {
    writeFileSync(
      heartbeatPath(streamKey),
      JSON.stringify({ stream: streamKey, ledger, latestLedger, at: new Date().toISOString() }),
    );
  } catch {
    // A heartbeat that cannot be written must never stop indexing.
  }
}

import { pageRetryFromEnv, pageStoreFromEnv } from './page-store.js';

/**
 * Prunes oldest ledgers in chunks until the database (+ WAL) fits under
 * `sizeBytes`, then checkpoints to reclaim space. Returns the number of
 * ledgers removed. The store stops on its own once a chunk removes nothing,
 * so a store that cannot shrink further does not loop forever.
 */
export async function pruneToSize(
  store: EventStore,
  dbPath: string,
  sizeBytes: number,
  options: {
    chunkLedgers?: number;
    log?: (message: string) => void;
  } = {},
): Promise<number> {
  const log = options.log ?? (() => {});
  const before = databaseSizeBytes(dbPath);
  if (before <= sizeBytes) return 0;
  const result = await store.pruneToSize(sizeBytes, options.chunkLedgers);
  if (result.ledgersRemoved > 0) {
    log(
      `size target ${sizeBytes}B: pruned ${result.rowsRemoved} event(s) across ${result.ledgersRemoved} ledger(s), ` +
        `${before} -> ${databaseSizeBytes(dbPath)} bytes` +
        (result.withinTarget ? '' : ' (still over target)'),
    );
  }
  return result.ledgersRemoved;
}

/** What the indexer asks of the poller, from the resolved configuration. */
export function pollerOptionsFor(config: LensConfig): PollerOptions {
  return {
    contractIds: config.contractIds,
    pageSize: config.pageSize,
    pollIntervalMs: config.pollIntervalMs,
    maxPollIntervalMs: config.maxPollIntervalMs,
    // Each contract on its own schedule (#347), jittered (#346), and stopped
    // on its own after repeated failures when a limit is set (#352).
    streamPollIntervalMs: config.streamPollIntervalMs,
    pollJitter: config.pollJitter ? DEFAULT_POLL_JITTER : 0,
    maxConsecutiveFailures: config.maxConsecutiveFailures,
    // Fail fast when `--network` and the node disagree (#139). This is the
    // exact combination that otherwise indexes testnet data as mainnet.
    networkPassphrase: config.network.networkPassphrase,
    reorgDepth: config.reorgDepth,
    ...(config.pageSizeBounds ? { pageSizeBounds: config.pageSizeBounds } : {}),
    ...(config.startLedger !== undefined ? { startLedger: config.startLedger } : {}),
    ...(config.fromNow ? { fromNow: true } : {}),
    ...(config.endLedger !== undefined ? { endLedger: config.endLedger } : {}),
    ...(config.topics && config.topics.length > 0 ? { topics: config.topics } : {}),
    ...(config.eventType !== undefined ? { eventType: config.eventType } : {}),
    ...(config.summaryIntervalMs !== undefined ? { summaryIntervalMs: config.summaryIntervalMs } : {}),
  };
}

/**
 * Runs the full pipeline: Module 1 polls, Module 2 decodes and stores.
 *
 * This is the only place the two modules meet. `RawEvent` and `RawEventInput`
 * are structurally identical by design, so nothing has to be converted here —
 * if that ever stops type-checking, the data contract has drifted and both
 * READMEs need updating.
 */
export async function runIndexer(options: IndexerOptions): Promise<IndexerResult> {
  const { config } = options;
  const log = options.log ?? (() => {});
  // Dry-run: fetch and decode as normal, print a per-page summary, write
  // nothing. Returns here so none of the normal path's side effects (metrics
  // server, spec fetching, archive backfill, size pruning, heartbeat) ever
  // start — a dry run must be safe to invoke with any existing config (#360).
  if (options.dryRun) {
    const store = new SqliteEventStore({ path: config.dbPath });
    const client = new FailoverRpcClient({
      rpcUrls: config.rpcUrls,
      ...(Object.keys(config.rpcHeaders).length > 0 ? { headers: config.rpcHeaders } : {}),
      retry: {
        ...config.retry,
        onRetry: (attempt, delay, error) =>
          log(`rpc retry ${attempt} in ${delay}ms: ${error instanceof Error ? error.message : String(error)}`),
      },
    });
    const cursors = new DryRunCursorStore(new StoreBackedCursors(store));
    const logDry = (m: string): void => log(`[dry-run] ${m}`);
    const poller = new EventPoller(
      {
        contractIds: config.contractIds,
        pageSize: config.pageSize,
        pollIntervalMs: config.pollIntervalMs,
        maxPollIntervalMs: config.maxPollIntervalMs,
        networkPassphrase: config.network.networkPassphrase,
        reorgDepth: 0, // a reorg check reads + writes; dry-run skips it
        ...(config.pageSizeBounds ? { pageSizeBounds: config.pageSizeBounds } : {}),
        ...(config.startLedger !== undefined ? { startLedger: config.startLedger } : {}),
        ...(config.fromNow ? { fromNow: true } : {}),
        ...(config.endLedger !== undefined ? { endLedger: config.endLedger } : {}),
        ...(config.topics && config.topics.length > 0 ? { topics: config.topics } : {}),
        ...(config.eventType !== undefined ? { eventType: config.eventType } : {}),
      },
      {
        client,
        cursors,
        ...(options.signal ? { signal: options.signal } : {}),
        log: logDry,
      },
    );

    let seen = 0;
    let wouldInsert = 0;
    let lastLedger = 0;
    try {
      logDry(
        `dry-run: indexing ${config.network.name} (${config.network.rpcUrl}) against ${config.dbPath}; ` +
          `${config.contractIds.length || 'all'} contract(s), stream "${poller.cursorKey}" (writes nothing)`,
      );
      for await (const batch of poller.stream()) {
        // "new" is computed against what is already stored, not assumed — a
        // dry run over already-indexed history must not report everything new.
        let newInPage = 0;
        for (const e of batch.events) {
          if ((await store.getEvent(e.id)) === null) newInPage++;
        }
        seen += batch.events.length;
        wouldInsert += newInPage;
        lastLedger = batch.progress.ledger;
        const { lagLedgers, lagSeconds, measuredLagSeconds } = batch.progress;
        const lagText = measuredLagSeconds !== null ? `${measuredLagSeconds}s` : `~${lagSeconds}s est.`;
        logDry(
          `ledger ${batch.progress.ledger}/${batch.progress.latestLedger}: ` +
            `${newInPage} would be new of ${batch.events.length} (${wouldInsert} total, ${seen} seen)` +
            (lagLedgers > 0 ? `, ~${lagLedgers} ledgers behind (${lagText})` : ', caught up'),
        );
        if (options.maxEvents !== undefined && seen >= options.maxEvents) {
          logDry(`reached maxEvents (${options.maxEvents})`);
          break;
        }
        if (options.stopWhenCaughtUp && batch.progress.caughtUp) {
          logDry(`caught up at ledger ${batch.progress.latestLedger}`);
          break;
        }
        if (config.endLedger !== undefined && batch.progress.ledger >= config.endLedger) {
          logDry(`reached endLedger (${config.endLedger})`);
          break;
        }
      }
    } finally {
      await store.close();
    }
    return { inserted: 0, seen, lastLedger };
  }

  const metricsPort = parseMetricsPort(process.env.LENS_METRICS_PORT);
  const metrics = new IngestMetrics();
  // One cap on RPC requests per second for every contract stream (#348).
  const maxRequestsPerSecond = parseMaxRequestsPerSecond(process.env.LENS_RPC_MAX_RPS);
  // `LENS_LOG_LEVEL=debug` adds one line per getEvents page (#349).
  const debug = parseLogLevel(process.env.LENS_LOG_LEVEL) === 'debug' ? (m: string) => log(`debug ${m}`) : undefined;

  const store = new SqliteEventStore({ path: config.dbPath, typedFieldIndex: config.typedFieldIndex });

  // Single-instance guard for SQLite (#367): two indexers on one file would
  // interleave cursors and hit busy errors. Postgres uses advisory locks (#366).
  const isPostgres = config.dbPath.startsWith('postgres://') || config.dbPath.startsWith('postgresql://');
  let releaseSqliteLock: (() => void) | undefined;
  let releaseAdvisoryLock: (() => Promise<void>) | undefined;
  if (!isPostgres) {
    releaseSqliteLock = acquireSqliteLock(config.dbPath);
  }

  // Factories to follow (#355), and where their children are remembered.
  const factories = parseFactorySpecs(process.env.LENS_FACTORIES);
  const maxLagLedgers = process.env.LENS_RPC_MAX_LAG_LEDGERS ? Number(process.env.LENS_RPC_MAX_LAG_LEDGERS) : undefined;
  if (maxLagLedgers !== undefined && !(Number.isInteger(maxLagLedgers) && maxLagLedgers >= 0)) {
    throw new Error(`LENS_RPC_MAX_LAG_LEDGERS must be a whole number of ledgers, got ${process.env.LENS_RPC_MAX_LAG_LEDGERS}`);
  }
  const buildClient = (rpcUrls: string[], rpcHeaders: Record<string, string>): FailoverRpcClient =>
    new FailoverRpcClient({
      metrics,
      // A provider trailing the others is warned about and deprioritised (#353);
      // a page whose ledgers go backwards is warned about too (#354).
      onWarning: (m) => log(`warning: ${m}`),
      ...(maxLagLedgers !== undefined ? { maxLagLedgers } : {}),
      rpcUrls,
      ...(maxRequestsPerSecond !== undefined ? { maxRequestsPerSecond } : {}),
      ...(Object.keys(rpcHeaders).length > 0 ? { headers: rpcHeaders } : {}),
      ...(config.rpc.caFile ? { caFile: config.rpc.caFile } : {}),
      ...(config.rpc.requestTimeoutMs !== undefined ? { requestTimeoutMs: config.rpc.requestTimeoutMs } : {}),
      retry: {
        ...config.retry,
        onRetry: (attempt, delay, error) =>
          log(`rpc retry ${attempt} in ${delay}ms: ${error instanceof Error ? error.message : String(error)}`),
      },
    });

  let client = buildClient(config.rpcUrls, config.rpcHeaders);

  // Sharding (#365): each process takes the contracts whose stable hash mod M
  // equals N, so M processes cover every stream exactly once.
  let contractIds = config.contractIds;
  if (config.shard) {
    const { index, count: total } = config.shard;
    contractIds = shardContracts(config.contractIds, index, total);
    log(`shard ${index}/${total}: ${contractIds.length} of ${config.contractIds.length} contract(s) assigned`);
  }

  // No cursorKey override: the poller keys each contract's saved position to
  // that contract plus the shared filters, so adding a contract does not
  // disturb anyone else's resume point (#142) and a single-contract run keeps
  // the key earlier versions produced (#127).
  const poller = new EventPoller(
    // `contractIds` is the resolved set (factories and shard applied), not the raw config list.
    { ...pollerOptionsFor(config), contractIds },
    {
      // Each page is stored here, before its cursor moves; a failed write is
      // retried from the same cursor rather than ending the run (#364).
      processPage: (batch) => pages.handle(batch),
      pageRetry: pageRetryFromEnv(),
      // A getter so a SIGHUP credential reload (#368) swaps the client between
      // pages without interrupting a request already in flight.
      get client() {
        return client;
      },
      metrics,
      ...(factories.length > 0
        ? { factories, factoryChildren: new FileFactoryChildStore(join(dirname(config.dbPath), 'factory-children.json')) }
        : {}),
      cursors: new StoreBackedCursors(store),
      reorgStore: new StoreBackedReorgs(store, contractIds),
      ...(debug ? { debug } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      log,
      // Periodic per-stream summary lines at info level (#380).
      info: log,
      // Written on every completed poll, even when the page yielded no events,
      // so a quiet contract at the tip does not look unhealthy (#207).
      onPoll: (progress) => writeHeartbeat(progress.cursorKey, progress.ledger, progress.latestLedger),
      // Ledgers lost to RPC retention are read back from the archive when one
      // is configured, and recorded either way (#345).
      ...(config.archiveUrl ? { archive: new StellarArchiveSource({ archiveUrl: config.archiveUrl }) } : {}),
      onGap: (gap) => recordGap(store, gap),
      onStreamFailed: (failure) => markStreamFailed(store, failure),
    },
  );

  const specs = config.fetchSpecs
    ? new SpecFetcher(store, rpcSpecSource(config.network.rpcUrl, config.rpcHeaders), { log })
    : undefined;
  const pages = pageStoreFromEnv({
    store,
    rpcUrl: config.rpcUrls[0] ?? config.network.rpcUrl,
    headers: config.rpcHeaders,
    retry: config.retry,
    metrics,
    log,
  });
  specs?.enqueue(contractIds);

  // SIGHUP reloads RPC credentials (#368): re-read URLs and headers, build a
  // fresh client, and swap it in. The poller picks it up on its next page.
  const onSighup = (): void => {
    try {
      const reloaded = options.reloadRpc
        ? options.reloadRpc()
        : { rpcUrls: config.rpcUrls, rpcHeaders: config.rpcHeaders };
      client = buildClient(reloaded.rpcUrls, reloaded.rpcHeaders);
      log(`SIGHUP: reloaded RPC credentials (${reloaded.rpcUrls.length} url(s))`);
    } catch (error) {
      log(`SIGHUP: reload failed, keeping previous credentials: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  process.on('SIGHUP', onSighup);

  let inserted = 0;
  let seen = 0;
  let lastLedger = 0;
  let metricsServer: Awaited<ReturnType<typeof startMetricsServer>> | undefined;
  let sizeTimer: ReturnType<typeof setInterval> | undefined;
  let sizePruning = false;
  // Backfill progress (#376): log a percentage + ETA every N pages while the
  // stream has a known end (an endLedger or the current tip).
  const progressEveryPages = Math.max(1, Number(process.env.LENS_BACKFILL_PROGRESS_EVERY_PAGES) || 10);
  let pagesProcessed = 0;
  let lastProgressSample: { ledger: number; atMs: number } | null = null;

  try {
    // Postgres failover (#366): hold a session-level advisory lock for this
    // shard. A standby blocks here until the active process dies, then takes
    // over from the cursor persisted in the database.
    if (isPostgres) {
      const key = advisoryLockKey(config.shard?.index);
      const lockStore = store as unknown as {
        acquireAdvisoryLock?: (key: number) => Promise<() => Promise<void>>;
      };
      if (typeof lockStore.acquireAdvisoryLock === 'function') {
        log(`waiting for advisory lock ${key}${config.shard ? ` (shard ${config.shard.index}/${config.shard.count})` : ''}`);
        releaseAdvisoryLock = await lockStore.acquireAdvisoryLock(key);
        log(`acquired advisory lock ${key}`);
      } else {
        log('WARNING: store does not support advisory locks; failover is disabled');
      }
    }

    if (metricsPort !== undefined) {
      metricsServer = await startMetricsServer(
        metrics,
        metricsPort,
        process.env.LENS_METRICS_HOST ?? '127.0.0.1',
        Math.max(config.pollIntervalMs * 3, 1000),
      );
      log(`metrics listening on ${process.env.LENS_METRICS_HOST ?? '127.0.0.1'}:${metricsPort}/metrics`);
    }
    log(
      `indexing ${config.network.name} (${config.network.rpcUrl}) tinto ${config.dbPath}; ` +
        `${contractIds.length || 'all'} contract(s), stream "${poller.cursorKey}"` +
        (config.shard ? `, shard ${config.shard.index}/${config.shard.count}` : ''),
    );

    if (config.archiveUrl && config.startLedger !== undefined) {
      const archive = new StellarArchiveSource({ archiveUrl: config.archiveUrl });
      const retention = await client.retention();
      const archiveEnd = Math.min(config.startLedger < retention.oldestLedger ? retention.oldestLedger - 1 : 0, retention.latestLedger);
      if (archiveEnd >= config.startLedger) {
        log(`backfilling ledgers ${config.startLedger}..${archiveEnd} from archive ${config.archiveUrl}`);
        const archived = await archive.getEvents({ startLedger: config.startLedger, endLedger: archiveEnd, filters: buildFilters(contractIds), limit: 10000 });
        const added = await store.insertEvents(archived.events);
        log(`archive backfill: +${added} new of ${archived.events.length} events through ledger ${archiveEnd}`);
      }
    }
    // A skewed local clock does not stop indexing, it makes every time-based
    // query misleading (#18) — so it is a warning, and it must not block startup.
    try {
      const skew = await client.clockSkew({ thresholdSeconds: config.clockSkewThresholdSeconds });
      if (skew.exceedsThreshold) {
        log(
          `WARNING: ${describeClockSkew(skew)}, beyond the ${skew.thresholdSeconds}s threshold. ` +
            'fromTime/toTime queries use ledger close time and will be misleading; sync this machine with NTP, ' +
            'or set LENS_CLOCK_SKEW_THRESHOLD_SECONDS to silence this. Run `lens doctor` for details.',
        );
      }
    } catch (error) {
      log(`could not check clock skew: ${error instanceof Error ? error.message : String(error)}`);
    }

    // Optional size target: when the database grows past the cap, prune the
    // oldest ledgers in chunks until it fits, then checkpoint. Runs on an
    // interval so a long-running indexer stays within the operator's disk budget.
    if (config.maxDbSizeBytes !== undefined) {
      const target = config.maxDbSizeBytes;
      const intervalMs = config.pruneIntervalMs;
      const runSizePrune = async (): Promise<void> => {
        if (sizePruning) return;
        sizePruning = true;
        try {
          await pruneToSize(store, config.dbPath, target, { log });
          // After size pruning, apply time/ledger retention policies (per-contract overrides global).
          if (config.retention || config.contracts.some((c) => c.retention)) {
            const results = await applyRetentionPolicies(store, config.contracts, config.retention);
            for (const r of results) {
              if (r.removed > 0) {
                log(`retention: pruned ${r.removed} event(s) for ${r.contractId ?? 'all contracts'}`);
              }
            }
          }
        } catch (error) {
          log(`size prune failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          sizePruning = false;
        }
      };
      log(`size target ${target}B enabled; checking every ${intervalMs}ms`);
      sizeTimer = setInterval(() => void runSizePrune(), intervalMs);
      // Do not hold the process open just for the timer.
      sizeTimer.unref?.();
      void runSizePrune();
    } else if (config.retention || config.contracts.some((c) => c.retention)) {
      // No size target, but retention policies are configured: run them on the same interval.
      const intervalMs = config.pruneIntervalMs;
      const runRetention = async (): Promise<void> => {
        if (sizePruning) return;
        sizePruning = true;
        try {
          const results = await applyRetentionPolicies(store, config.contracts, config.retention);
          for (const r of results) {
            if (r.removed > 0) {
              log(`retention: pruned ${r.removed} event(s) for ${r.contractId ?? 'all contracts'}`);
            }
          }
        } catch (error) {
          log(`retention prune failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          sizePruning = false;
        }
      };
      log(`retention policies enabled; checking every ${intervalMs}ms`);
      sizeTimer = setInterval(() => void runRetention(), intervalMs);
      sizeTimer.unref?.();
      void runRetention();
    }

    // Write an initial heartbeat so the healthcheck passes before the first
    // poll completes.
    writeHeartbeat(poller.cursorKey, config.startLedger ?? 0, 0);

    for await (const batch of poller.stream()) {
      // Stored by the poller's processPage before the batch was yielded.
      const added = pages.lastAdded;
      // Watching every contract, the configured list is empty, so specs are
      // looked up as contracts first appear. Already-seen ids are a Set hit.
      specs?.enqueue(batch.events.map((e) => e.contractId));
      inserted += added;
      seen += batch.events.length;
      lastLedger = batch.progress.ledger;

      // Lag comes from the poller rather than being recomputed here, so the
      // CLI, the metrics endpoint and the API all report the same number.
      const { lagLedgers, lagSeconds, measuredLagSeconds } = batch.progress;
      // Measured from the last event's close time when there is one (#134);
      // the ~5 s-per-ledger estimate only stands in when there is not.
      const lagText = measuredLagSeconds !== null ? `${measuredLagSeconds}s` : `~${lagSeconds}s est.`;
      log(
        `ledger ${batch.progress.ledger}/${batch.progress.latestLedger}: ` +
          `+${added} new of ${batch.events.length} (${inserted} total)` +
          (lagLedgers > 0 ? `, ~${lagLedgers} ledgers behind (${lagText})` : ', caught up'),
      );

      pagesProcessed += 1;
      const backfillEnd = config.endLedger ?? batch.progress.latestLedger;
      if (backfillEnd > 0 && pagesProcessed % progressEveryPages === 0) {
        const nowMs = Date.now();
        const progress = computeBackfillProgress(batch.progress.ledger, backfillEnd, lastProgressSample, nowMs);
        lastProgressSample = { ledger: batch.progress.ledger, atMs: nowMs };
        const etaText = progress.etaSeconds === null ? 'unknown' : formatEta(progress.etaSeconds);
        log(
          `backfill ${progress.percent.toFixed(1)}% (${progress.current}/${progress.end}), ETA ${etaText}`,
        );
      }

      if (options.maxEvents !== undefined && seen >= options.maxEvents) {
        log(`reached maxEvents (${options.maxEvents})`);
        break;
      }
      if (options.stopWhenCaughtUp && batch.progress.caughtUp) {
        log(`caught up at ledger ${batch.progress.latestLedger}`);
        break;
      }
      if (config.endLedger !== undefined && batch.progress.ledger >= config.endLedger) {
        log(`reached endLedger (${config.endLedger})`);
        break;
      }
    }
  } finally {
    process.off('SIGHUP', onSighup);
    if (sizeTimer) clearInterval(sizeTimer);
    // A lookup still queued is cheap to redo next run; one in flight is
    // allowed to finish so it never writes to a closed store.
    specs?.stop();
    await specs?.idle();
    try {
      if (metricsServer) await closeMetricsServer(metricsServer);
    } finally {
      try {
        if (releaseAdvisoryLock) await releaseAdvisoryLock();
      } finally {
        try {
          await store.close();
        } finally {
          releaseSqliteLock?.();
        }
      }
    }
  }

  return { inserted, seen, lastLedger };
}
