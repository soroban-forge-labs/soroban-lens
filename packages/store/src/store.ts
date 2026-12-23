import type {
  ContractSpecRecord,
  ContractSpecVersion,
  TimeBucket,
  TimeBucketCount,
  TopicCount,
  AddressContractSummary,
  ContractPage,
  ContractSummary,
  EventPage,
  EventQuery,
  LensEvent,
  ListTopicsOptions,
  RawEventInput,
  StoreStats,
  StreamState,
  IngestGapRecord,
  CursorCheck,
  TransactionRecord,
  AggregateOp,
  AggregateBucket,
  AggregateResult,
  SavedQuery,
  StoreStatsOptions,
} from './types.js';
import type { DailyRollupRow, IntegrityProblem, TypedFieldValuesPage, TypedFieldValuesQuery } from './analytics.js';

export type { StoreStats };

/**
 * The storage trait. Everything above Module 2 — the API, the CLI — depends on
 * this interface and never on SQLite directly, which is what keeps a Postgres is a
 * drop-in addition rather than a rewrite.
 *
 * Implementations must guarantee:
 *
 * - `insertEvents` is idempotent on `LensEvent.id`. Module 1 delivers
 *   at-least-once, so the same event will arrive twice and must not duplicate.
 * - `queryEvents` returns events ordered by `id`, which for Soroban event ids
 *   is the same as ledger order.
 * - Pagination is keyset, not offset: a page boundary stays correct while new
 *   events are being written behind it.
 */
export interface EventStore {
  /** Which storage engine this is, reported by the API's `/status` (#458). */
  readonly backend: 'sqlite' | 'postgres';

  /** Apply any pending migrations. Safe to call repeatedly. */
  migrate(): Promise<void>;

  /**
   * Roll back every applied migration above `toVersion`, most recent first.
   * @returns the versions actually rolled back, in the order they were undone.
   * @throws if any migration in that range has no `down` — nothing is rolled
   *   back, not even the ones that could be, so a database never ends up
   *   between two supposedly-atomic states.
   */
  migrateDown(toVersion: number): Promise<number[]>;

  /**
   * Fully repopulate the full-text search index from `events`, from scratch.
   *
   * Triggers keep events_fts in sync automatically on every write, so this is
   * for recovery — the tokenizer changed, the index is suspected corrupt — not
   * something a normal write path needs to call.
   */
  rebuildSearchIndex(): Promise<void>;

  /**
   * Write every event as NDJSON (one decoded LensEvent per line) to
   * `destPath` — a format that outlives this backend, unlike a raw copy of
   * the database file. Consistent even while the indexer is writing:
   * internally takes a point-in-time snapshot before reading from it.
   * With `filter` (#155), only events matching it are written — the same
   * `EventQuery` semantics as queryEvents.
   * @returns how many events were written.
   */
  exportSnapshot(destPath: string, filter?: EventQuery): Promise<number>;

  /**
   * Read an NDJSON snapshot written by exportSnapshot() (or `lens seed`'s
   * fixture format is not this — see the CLI) and insert every event.
   * Idempotent the same way insertEvents() is: importing the same snapshot
   * twice does not duplicate rows.
   * @returns how many rows were newly inserted.
   */
  importSnapshot(srcPath: string): Promise<number>;

  /**
   * Force a WAL checkpoint. A continuously-writing indexer with a long-lived
   * reader (the API, kept open by an in-flight request) can grow `-wal`
   * without bound between natural checkpoints, which looks like a disk leak.
   * `'TRUNCATE'` — the default — is the only mode that actually shrinks the
   * file on disk; the others merely flush into the main database.
   */
  checkpoint(mode?: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE'): Promise<void>;

  /**
   * Decode and persist raw RPC events.
   * @returns how many rows were newly inserted (duplicates are not counted).
   */
  insertEvents(events: RawEventInput[]): Promise<number>;

  /** Persist already-decoded events, e.g. when replaying a fixture. */
  insertDecoded(events: LensEvent[]): Promise<number>;

  getEvent(id: string): Promise<LensEvent | null>;

  queryEvents(query: EventQuery): Promise<EventPage>;

  /**
   * Stream every event matching `query`, paging internally (#192).
   *
   * For a caller that wants "all matching events" — an export, a backfill, a
   * batch job — rather than one page at a time: `queryEvents` forces it to
   * hold the whole cursor-paging loop itself, and a naive `limit:
   * Number.MAX_SAFE_INTEGER` call forces the backend to materialise every
   * row before the caller sees the first one. `streamEvents` pages
   * internally with a bounded page size and yields events as each page
   * arrives, so memory stays bounded by one page, not by the result size.
   *
   * `query.cursor`/`direction` are honoured as the starting point; `limit` is
   * the internal page size (defaults as `queryEvents` does) rather than a cap
   * on the total — the stream runs to the end of the filtered set.
   */
  streamEvents(query?: EventQuery): AsyncIterable<LensEvent>;

  /**
   * The greatest event id in the store, or `null` when it is empty. Cheap enough
   * to call on every request: the API derives its `ETag` from it and the live
   * stream polls it to learn whether anything new was indexed.
   */
  getLatestEventId(): Promise<string | null>;

  /** Contracts seen so far, most recently active first. */
  listContracts(limit?: number): Promise<ContractSummary[]>;

  /**
   * Keyset-paginated contracts, most recently active first. The cursor pins a
   * ledger snapshot, so contracts that gain events mid-walk neither repeat nor
   * vanish: every contract is returned exactly once.
   */
  listContractsPage(limit?: number, cursor?: string): Promise<ContractPage>;

  /** Per-contract counts and first/last ledger for events mentioning `address`. */
  summarizeAddress(address: string): Promise<AddressContractSummary[]>;

  /** Summary for one ledger, or null if no indexed events exist for it. */
  getLedgerSummary(sequence: number): Promise<{ ledger: number; closedAt: string; eventCount: number } | null>;

  /**
   * Distinct values at one topic position for a contract, for building
   * filter UIs. A bare number keeps its old meaning (`limit`); an options
   * object may also name the `position` (0–3, default 0) to count (#153).
   */
  listTopics(
    contractId: string,
    options?: number | ListTopicsOptions,
  ): Promise<{ topic: string; count: number }[]>;

  /** Most frequent addresses at one topic position (or the value) for a contract. Optional: the in-memory store does not implement it. */
  listTopAddresses?(
    contractId: string,
    field: string,
    limit?: number,
  ): Promise<{ address: string; count: number }[]>;

  /**
   * Record a retention gap (#345). Keyed by stream and first missing ledger,
   * so reporting the same gap again — once backfilled, say — updates it
   * rather than adding a row. The first `detectedAt` is kept.
   */
  recordIngestGap(gap: IngestGapRecord): Promise<void>;

  /** Every recorded gap, ordered by stream key then first missing ledger. */
  listIngestGaps(): Promise<IngestGapRecord[]>;

  /**
   * Distinct first-topic values across every indexed contract, most frequent
   * first — "what event types exist in here at all", without paging the table.
   */
  countByTopic(limit?: number): Promise<TopicCount[]>;

  /**
   * Count events matching `query` per fixed-width time bucket, by ledger close
   * time (`fromTime`/`toTime` bound the range, as for `queryEvents`).
   * Buckets are aligned to the epoch, ordered oldest first, and sparse: a
   * bucket with no events is omitted. Each bucket includes its ledger bounds.
   * `limit`, `cursor` and `order` are ignored.
   */
  countByTimeBucket(query: EventQuery, bucket: TimeBucket): Promise<TimeBucketCount[]>;

  /**
   * The top distinct values of one typed field for one contract and event
   * name, most common first, with counts (#399). Needs the typed field index.
   * Capped at MAX_TYPED_FIELD_VALUES_LIMIT per page; page with `nextCursor`.
   */
  listTypedFieldValues(query: TypedFieldValuesQuery): Promise<TypedFieldValuesPage>;

  /** The (contract, topic, day) rollup rows, optionally for one contract (#400). */
  listDailyRollup(contractId?: string): Promise<DailyRollupRow[]>;

  /** Recompute the daily rollup from the events table (#400). Returns its row count. */
  rebuildDailyRollup(): Promise<number>;

  /**
   * Hide a contract (#389): it is left out of contract lists and of every
   * query that does not name it (`contractId` / `contractIds`), unless
   * `includeHidden` is set. Its rows stay. Returns false if already hidden.
   */
  hideContract(contractId: string): Promise<boolean>;

  /** Undo hideContract. Returns false if the contract was not hidden. */
  unhideContract(contractId: string): Promise<boolean>;

  listHiddenContracts(): Promise<{ contractId: string; hiddenAt: string }[]>;

  /**
   * Totals, plus per-contract row counts and approximate bytes when
   * `perContract` is set (#387). The per-contract figures are cached for
   * PER_CONTRACT_STATS_TTL_MS, since computing them reads every row.
   */
  /**
   * Aggregate a numeric typed field over the events matching `query`.
   *
   * The values are read from the typed-event-fields side table, so events do
   * not have to be decoded at read time. Exact i128 arithmetic is performed
   * in JavaScript (BigInt), since a stored 64-bit `numeric_value` cannot hold
   * an i128 outside its range — those rows carry only `text_value`.
   *
   * `bucket` groups results by ledger close time into fixed-width buckets.
   */
  aggregateTypedField(
    query: EventQuery,
    fieldName: string,
    op: AggregateOp,
    bucket?: TimeBucket,
  ): Promise<AggregateResult>;

  /**
   * Persist an EventQuery filter and return a short, shareable id.
   */
  saveQuery(query: EventQuery): Promise<string>;

  /** Fetch a saved query by its short id, or null when unknown. */
  getQuery(id: string): Promise<SavedQuery | null>;

  /** Every saved query, newest first. */
  listQueries(): Promise<SavedQuery[]>;

  getStats(options?: StoreStatsOptions): Promise<StoreStats>;

  /**
   * Record what a spec lookup found for one contract (#33).
   *
   * The contract's current record is replaced, but its spec history is kept
   * (#157): a record carrying a `wasmHash` is stored per Wasm hash, and a hash
   * that differs from the contract's current one starts a new version, so
   * events from before an upgrade keep decoding with the spec they were
   * emitted under. The new version starts at:
   *
   * 1. `record.fromLedger`, when the caller knows it;
   * 2. else the ledger of a stored `executable_update` system event that
   *    switched the contract to this hash — exact, when system events are
   *    indexed;
   * 3. else the ledger after the contract's newest stored event: everything
   *    already indexed is taken to predate the upgrade.
   *
   * A contract's first version starts at ledger 0. Saving the same hash again
   * (a refresh that found no upgrade) adds no version. Importing an older
   * Wasm with an explicit `fromLedger` below the current version's adds that
   * version to the history without replacing the current record.
   */
  saveContractSpec(record: ContractSpecRecord): Promise<void>;

  /** The stored spec record for a contract, or `null` if it was never looked up. */
  getContractSpec(contractId: string): Promise<ContractSpecRecord | null>;

  /**
   * Every Wasm version of a contract's spec, oldest first, entries included
   * (#157). Empty for a contract with no Wasm hash on record — a Stellar Asset
   * Contract, or one never looked up — whose events decode with
   * `getContractSpec` alone.
   */
  listContractSpecVersions(contractId: string): Promise<ContractSpecVersion[]>;

  /** Every stored spec record, without the entries themselves, ordered by contract id. */
  listContractSpecs(): Promise<Omit<ContractSpecRecord, 'entriesXdr'>[]>;

  saveStreamState(state: StreamState): Promise<void>;

  /**
   * Record a transaction's fee and resource usage (#359). Upsert on `txHash`:
   * a re-observed transaction replaces the row rather than appending, matching
   * how `saveContractSpec` behaves.
   */
  saveTransaction(record: TransactionRecord): Promise<void>;

  /** The stored transaction record, or `null` if capture is off or the transaction was never seen. */
  getTransaction(txHash: string): Promise<TransactionRecord | null>;
  loadStreamState(key: string): Promise<StreamState | null>;
  listStreamStates(): Promise<StreamState[]>;

  /**
   * For `lens verify` (#415/#190): compares every saved stream cursor's
   * ledger against the newest ledger actually present in `events`. A cursor
   * ahead of storage means a crash or a reordered write left the resume
   * position pointing past data that was never written, so a restart would
   * skip those events rather than refetch them.
   */
  verifyCursors(): Promise<CursorCheck[]>;

  /**
   * Drop the decoded form (`topics`/`value`) for events closed more than
   * `olderThanDays` ago, keeping the raw XDR so they can be re-decoded on
   * read (#413/#188). A no-op rerun only touches rows not already cold.
   * @returns the number of rows marked cold.
   */
  dropDecodedBefore(olderThanDays: number): Promise<number>;

  /**
   * Read-only liveness: the store is readable and at the expected schema.
   *
   * Safe to call on every request, so this is what the API's `/health` serves.
   * It deliberately does not test writability — see `writeProbe`.
   */
  healthCheck(): Promise<{ ok: boolean; detail: string }>;

  /**
   * Verify the store actually accepts writes, by performing one.
   *
   * A read-only mount, a full disk or a uid mismatch on a bind mount is
   * invisible to a read, so `lens doctor` runs this before the indexer starts.
   * It is a preflight check, not a request handler: it mutates the database and
   * takes the write lock, so nothing on a hot path should call it.
   */
  writeProbe(): Promise<{ ok: boolean; detail: string }>;

  /**
   * Record who sent each transaction (#358). Idempotent on the hash: a
   * transaction's source never changes, so a repeat is ignored. Returns the
   * rows added. Optional: stores without it do not keep sources.
   */
  saveTransactionSources?(sources: import('./transaction-sources.js').TransactionSource[]): Promise<number>;

  /** The recorded source account of each of `txHashes` that has one, keyed by hash. */
  getTransactionSources?(txHashes: string[]): Promise<Map<string, string>>;

  /**
   * Delete every event with `ledger < before`, returning the row count removed.
   *
   * Does not touch `stream_state`: pruning is about disk, not about where the
   * indexer resumes from, and the two must stay independent — a pruned
   * database is still a valid place to keep polling forward from.
   */
  pruneBefore(ledger: number): Promise<number>;

  /**
   * Delete events matching `filter`, returning the row count removed.
   *
   * The general form of `pruneBefore`, which is now a thin call to this: drop a
   * contract you no longer care about, drop anything older than N days without
   * working out which ledger that was, or both at once. Fields combine with
   * AND, so `{ contractId, olderThanDays: 30 }` keeps that contract's last
   * month and nothing else of it.
   *
   * An empty filter throws rather than matching everything — deleting the whole
   * table is the one outcome a caller never means to express by omission.
   *
   * The address, deep-topic and full-text side tables are cleaned with the
   * events, inside the same transaction, by `ON DELETE CASCADE` and the FTS
   * delete trigger. An implementation that cannot rely on those has to do it
   * itself; leaving an orphan row behind is a conformance failure, not a
   * detail, because a search would still match an event that no longer exists.
   *
   * Like `pruneBefore`, it never touches `stream_state`: pruning is about disk,
   * not about where the indexer resumes from.
   */
  prune(filter: PruneFilter, options?: PruneOptions): Promise<number>;

  /**
   * Reclaim disk space after deleting rows (#386). SQLite rewrites the whole
   * file with VACUUM: it takes an exclusive lock, can take minutes on a large
   * database, and needs free space up to the database's size while it runs.
   * Postgres runs a plain VACUUM (ANALYZE), which marks space reusable.
   */
  vacuum(): Promise<VacuumResult>;

  /**
   * Delete specific events by id, returning how many existed and were removed.
   *
   * For reorg repair (#3): when the network's history for a recent ledger no
   * longer matches what was stored, the rows it dropped — and rows whose
   * contents changed, before their replacement is inserted — go through here.
   * `insertEvents` is idempotent on id, so a changed row cannot be fixed by
   * re-inserting it alone. Unknown ids are ignored. Like `pruneBefore`, it
   * never touches stream state.
   */
  deleteEvents(ids: string[]): Promise<number>;

  /**
   * Delete the oldest events in ledger chunks until the on-disk size
   * (`bytes` + its WAL) fits under `targetBytes`, then checkpoint.
   *
   * This is the size-based counterpart to `pruneBefore`, for operators who
   * care about disk rather than a ledger horizon. It always prunes the
   * oldest rows first and stops as soon as the target is met.
   *
   * @param targetBytes Maximum combined size of the database and its WAL.
   * @param chunkLedgers How many ledgers to remove per pass. Defaults to
   *   a small chunk so a single pass never deletes more than needed.
   * @returns a summary of what was removed.
   */
  pruneToSize(targetBytes: number, chunkLedgers?: number): Promise<PruneToSizeResult>;

  /**
   * Re-run the decoder over stored rows and rewrite their decoded columns in
   * place, from the raw XDR that was always kept for exactly this.
   *
   * `decodeEvent` never throws — a bad event is stored with `decodeError` set
   * rather than dropped — so this is how a decoder fix actually reaches
   * already-indexed rows, without re-indexing from the network.
   *
   * @param all Re-decode every row, not only ones with `decodeError` set.
   *   For a decoder change that fixes the *shape* of previously-successful
   *   output rather than an outright failure.
   * @returns how many rows were rewritten.
   */
  redecode(all?: boolean): Promise<number>;

  /**
   * How many events are currently held in quarantine (#375). Reported by
   * `getStats` as `quarantineCount`.
   */
  countQuarantined?(): Promise<number>;

  /**
   * Check stored invariants: event JSON and topic projections are consistent,
   * and contract_summaries match a fresh aggregate over events. Nothing writes
   * these bugs today, but a disk fault, hand edit, or future migration bug
   * could leave one behind.
   * Also recomputes each inserted batch's checksum over its raw XDR (#395).
   * @returns one entry per affected event, contract summary or batch.
   */
  checkIntegrity(): Promise<IntegrityProblem[]>;

  /** Recompute one row's derived columns from its stored raw XDR. */
  repairRow(id: string): Promise<void>;

  /** Recompute one contract's summary from the events table. */
  repairContractSummary(contractId: string): Promise<void>;

  /**
   * Acquire a session-level advisory lock for `key` (a shard identifier),
   * blocking until it is available, and return a handle that releases it.
   *
   * This is the failover primitive for high availability (#366): the active
   * indexer holds the lock for its shard, and a standby calls this and waits.
   * Because the lock is session-level, the database releases it automatically
   * when the active process dies, so the standby wakes up and resumes from the
   * same `stream_state` cursor without any manual intervention.
   *
   * Optional: only backends with a native advisory-lock mechanism (Postgres)
   * implement it. Callers must check for its presence before relying on it.
   *
   * @param key The shard identifier. Implementations derive a deterministic
   *   64-bit lock key from it, so two processes naming the same shard contend
   *   for the same lock.
   * @returns A release function. Calling it more than once is a no-op.
   */
  acquireAdvisoryLock?(key: string): Promise<() => Promise<void>>;

  /**
   * Recompute every contract summary that checkIntegrity() flags as
   * mismatched, in one pass. Pruning updates summaries for affected
   * contracts as part of the same transaction as the delete, but this
   * gives `lens verify`/`lens repair` a way to recover the counters if a
   * summary ever drifts (e.g. from an older build, a direct DB edit, or a
   * crash that rolled back the delete but not a concurrent writer's view).
   * @returns the contract ids that were repaired.
   */
  repairAllContractSummaries(): Promise<string[]>;

  /**
   * Store an event whose raw XDR could not be parsed at all, together with the
   * error it failed with, so it cannot block the page it arrived on (#375).
   * Idempotent on the event id: the same bad event delivered twice is one row.
   */
  insertQuarantined?(entry: QuarantinedEventInput): Promise<void>;

  /** Quarantined events, most recently quarantined first. */
  listQuarantined?(limit?: number): Promise<QuarantinedEvent[]>;

  close(): Promise<void>;
}

/** A raw event that could not be decoded, as handed to the quarantine table. */
export interface QuarantinedEventInput {
  /** The event id, when one could be determined from the raw payload. */
  id: string;
  /** The raw payload exactly as received. */
  rawXdr: string;
  /** Why decoding failed. */
  error: string;
}

/** A quarantined event as stored. */
export interface QuarantinedEvent extends QuarantinedEventInput {
  /** Unix seconds at which the event was quarantined. */
  quarantinedAt: number;
}

/**
 * A held advisory lock. Call `release` to give it up; the underlying backend
 * also releases it if the holding process dies.
 */
export interface LockHandle {
  /** The shard key this lock was acquired for. */
  readonly key: string;
  /** Release the lock. Idempotent. */
  release(): Promise<void>;
}

/**
 * A topic position held in its own indexed column, `topic0`…`topic3`.
 *
 * Positions past this live in the `event_topics` side table instead (#164) and
 * are not countable this way; see `INDEXED_TOPIC_DEPTH`.
 */
export type TopicPosition = 0 | 1 | 2 | 3;

/**
 * Shared implementation of `EventStore.streamEvents` (#192): repeatedly call
 * `queryEvents`, following `nextCursor`, yielding events page by page.
 * Every backend's `streamEvents` is a one-line call to this with its own
 * `queryEvents` bound in, so the paging logic — and its edge cases around
 * `direction` and an empty result — lives in exactly one place.
 */
export async function* streamEventsViaPaging(
  queryEvents: (query: EventQuery) => Promise<EventPage>,
  query: EventQuery = {},
): AsyncGenerator<LensEvent> {
  let cursor = query.cursor;
  const direction = query.direction ?? 'forward';
  for (;;) {
    const page = await queryEvents({ ...query, cursor, direction, skipTotal: true });
    for (const event of page.events) yield event;
    const next = direction === 'backward' ? page.prevCursor : page.nextCursor;
    if (next === null || page.events.length === 0) return;
    cursor = next;
  }
}



/** Options for `prune` (#386). */
export interface PruneOptions {
  /**
   * SQLite: VACUUM after deleting so the file shrinks. Defaults to true;
   * `lens prune` only does it with --vacuum. Ignored by Postgres.
   */
  vacuum?: boolean;
}

export interface VacuumResult {
  /** Database size before and after, in bytes, where the backend knows it. */
  beforeBytes: number | null;
  afterBytes: number | null;
}

/** At most this many contracts in `getStats({ perContract: true })` (#387). */
export const PER_CONTRACT_STATS_LIMIT = 50;
/** How long the per-contract figures are reused before being recomputed. */
export const PER_CONTRACT_STATS_TTL_MS = 5 * 60_000;

/**
 * What to delete. At least one field must be set, and they combine with AND.
 */
export interface PruneFilter {
  /** Only this contract's events. */
  contractId?: string;
  /** Events below this ledger, the same bound `pruneBefore` takes. */
  beforeLedger?: number;
  /**
   * Events whose ledger closed more than this many days ago, by
   * `closed_at_unix` — ledger close time, not when the row was indexed, so a
   * backfill does not get a fresh lease on life. Fractional days are allowed.
   */
  olderThanDays?: number;
}

/** A `PruneFilter` with `olderThanDays` resolved against a clock. */
export interface ResolvedPruneFilter {
  contractId?: string | undefined;
  beforeLedger?: number | undefined;
  /** Unix seconds; events closing strictly before this go. */
  beforeClosedAtUnix?: number | undefined;
}

/**
 * Validate a `PruneFilter` and turn `olderThanDays` into an absolute cutoff.
 *
 * Shared by every implementation so none of them can disagree about what an
 * empty filter means, or land a day's rounding somewhere else. The SQL stays
 * each backend's own business; the meaning does not.
 *
 * @param nowMs Milliseconds since the epoch, injectable so a test need not wait.
 */
export function resolvePruneFilter(filter: PruneFilter, nowMs: number): ResolvedPruneFilter {
  const { contractId, beforeLedger, olderThanDays } = filter;

  if (contractId === undefined && beforeLedger === undefined && olderThanDays === undefined) {
    throw new Error(
      'prune needs at least one of contractId, beforeLedger or olderThanDays; ' +
        'an empty filter would delete every event, which pruneBefore(Infinity) says out loud.',
    );
  }
  if (contractId !== undefined && contractId === '') {
    throw new Error('prune: contractId must not be empty');
  }
  if (beforeLedger !== undefined && (!Number.isFinite(beforeLedger) || !Number.isInteger(beforeLedger))) {
    throw new Error(`prune: beforeLedger must be an integer, got ${String(beforeLedger)}`);
  }
  if (olderThanDays !== undefined && (!Number.isFinite(olderThanDays) || olderThanDays <= 0)) {
    throw new Error(`prune: olderThanDays must be a positive number of days, got ${String(olderThanDays)}`);
  }

  return {
    contractId,
    beforeLedger,
    beforeClosedAtUnix:
      olderThanDays === undefined ? undefined : Math.floor(nowMs / 1000 - olderThanDays * 86_400),
  };
}

/** Result of a size-based prune pass. */
export interface PruneToSizeResult {
  /** How many event rows were deleted. */
  rowsRemoved: number;
  /** How many ledgers were deleted (at least one row each). */
  ledgersRemoved: number;
  /** The highest ledger that was pruned, `null` if nothing was. */
  highestPrunedLedger: number | null;
  /** Combined database + WAL bytes after the pass. */
  sizeBytesAfter: number;
  /** Whether the store fits under the target after the pass. */
  withinTarget: boolean;
}

/** Ceiling on `limit`, enforced by every implementation. */
export const DEFAULT_MAX_QUERY_LIMIT = 1000;

/** Most contract ids one `contractIds` filter may name. */
export const MAX_CONTRACT_IDS = 100;

/**
 * Ceiling on `limit`, overridable with `LENS_MAX_QUERY_LIMIT`.
 *
 * Read once at module load rather than per call, so every layer — the store's
 * clamp, the API's rejection message and the served OpenAPI spec — agree on
 * one number for the life of the process.
 *
 * An unusable value falls back to the default: an operator who typo'd this
 * wants the documented behaviour, not a ceiling of NaN that rejects every
 * request.
 */
export const MAX_QUERY_LIMIT: number = resolveMaxQueryLimit(process.env.LENS_MAX_QUERY_LIMIT);

export function resolveMaxQueryLimit(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_MAX_QUERY_LIMIT;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1) return DEFAULT_MAX_QUERY_LIMIT;
  return Math.trunc(value);
}
export const DEFAULT_QUERY_LIMIT = 50;

/**
 * Most contracts a single `EventQuery.contractIds` may OR together. Bound for
 * the same reason `limit` is: an unbounded `IN` list is an unbounded plan.
 */
export const MAX_QUERY_CONTRACT_IDS = 20;

export function normaliseLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_QUERY_LIMIT;
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_QUERY_LIMIT);
}
