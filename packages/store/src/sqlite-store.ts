import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { randomBytes, randomUUID } from 'node:crypto';
import { decodeContractCursor, encodeContractCursor } from './contract-cursor.js';
import { existsSync, mkdirSync, statSync, createWriteStream, createReadStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  decodeEvent,
  decodeScVal,
  topicKey,
  topicType,
  extractAddresses,
  parseMuxedAddress,
  transferToMuxedId,
  COLD_MARKER,
} from './decode.js';
import { decodeTypedFields, validateTypedFieldQuery, decoderFromRecord, encodeSortableDecimal } from './typed-fields.js';
import { ContractSpecTimeline, executableUpdateWasmHash } from './spec.js';
import {
  isVersionedSpec,
  planSpecVersion,
  redundantSpecVersions,
  specVersionFromRow,
  upgradeStartLedger,
  type StoredSpecVersion,
} from './spec-versions.js';
import { encodeXdrColumn, decompressXdrColumn, compressionRatioOf } from './xdr-compression.js';
import { LENS_VERSION } from './lens-version.js';
import { PER_CONTRACT_STATS_LIMIT, PER_CONTRACT_STATS_TTL_MS, type PruneOptions, type VacuumResult } from './store.js';
import {
  ROLLUP_DAY_SECONDS,
  batchChecksum,
  decodeTypedSortCursor,
  decodeValuesCursor,
  encodeTypedSortCursor,
  encodeValuesCursor,
  rollupFilter,
  typedFieldValuesLimit,
  typedSortIsNumeric,
  validateTypedFieldValuesQuery,
  validateTypedSort,
  type DailyRollupRow,
  type IntegrityProblem,
  type TypedFieldValuesPage,
  type TypedFieldValuesQuery,
} from './analytics.js';
import type { Logger } from './logger.js';
import { LATEST_SCHEMA_VERSION, MIGRATIONS } from './schema.js';
import {
  normaliseLimit,
  MAX_QUERY_CONTRACT_IDS,
  resolvePruneFilter,
  streamEventsViaPaging,
  type EventStore,
  type PruneFilter,
  type PruneToSizeResult,
  type ResolvedPruneFilter,
} from './store.js';
import type {
  ContractSpecRecord,
  ContractSpecVersion,
  AddressContractSummary,
  ContractPage,
  ContractSummary,
  CursorCheck,
  DecodedValue,
  EventPage,
  EventQuery,
  LensEvent,
  ListTopicsOptions,
  RawEventInput,
  StoreStats,
  StreamState,
  IngestGapRecord,
  TimeBucket,
  TimeBucketCount,
  TopicCount,
  TransactionRecord,
  AggregateOp,
  AggregateResult,
  SavedQuery,
  ContractStorageStats,
  StoreStatsOptions,
} from './types.js';

export interface SqliteStoreOptions {
  /** File path, or ':memory:' for an ephemeral database. */
  path: string;
  /** Run migrations on construction. Defaults to true. */
  migrateOnOpen?: boolean;
  /**
   * Open the file read-only: no migration, no WAL setup, no checkpoint timer,
   * and every write method throws before it reaches SQLite. For consumers that
   * never write (the API), and for pointing a reader at a snapshot another
   * process owns. An unmigrated database is then reported by getStats/health,
   * not fixed.
   *
   * `exportSnapshot` and `backupTo` still work: both only read this store and
   * write somewhere else, which is exactly what a read-only snapshot is for.
   * `writeProbe` answers `{ ok: false }` rather than throwing, since "can this
   * be written to" is the question it exists to answer.
   *
   * Rejected for ':memory:', which this connection creates empty — there would
   * be nothing to read.
   */
  readOnly?: boolean;
  /**
   * Structured logger for migration events — the store and the API share the
   * same `Logger` shape from ./logger.js. Defaults to a no-op, so passing
   * nothing keeps a library consumer's stderr silent, exactly as before this
   * existed.
   */
  log?: Logger;
  /**
   * How often to run PRAGMA wal_checkpoint(TRUNCATE) automatically while the
   * store is open, in milliseconds. A continuously-writing indexer with a
   * long-lived reader can otherwise grow `-wal` without bound between
   * SQLite's own natural checkpoints. 0 disables the timer — for :memory:,
   * for a short-lived CLI command that opens and closes quickly, or for a
   * caller that wants to call checkpoint() itself on its own schedule.
   * Defaults to 60000 (one minute) for a file-backed database, 0 for
   * :memory:, where there is no WAL to grow.
   */
  checkpointIntervalMs?: number;
  /**
   * How long a filtered COUNT(*) result is reused before being recomputed, in
   * milliseconds. `total` on a page served from cache carries
   * `totalIsEstimate: true`. COUNT(*) with a WHERE clause is a full scan of
   * the matching rows — on a busy filter under repeated polling it dominates
   * response time for a number most UIs render as "about N", not read to the
   * row. 0 disables caching, for anything that genuinely needs an exact,
   * instant count on every call. Defaults to 2000ms.
   */
  countCacheTtlMs?: number;
  /** Clock for the count cache's TTL, swappable in tests. Defaults to Date.now. */
  now?: () => number;
  /**
   * Test-only: force FTS5 to be treated as unavailable regardless of what
   * this build actually has, so the "no FTS5" path (#32's Node 22.13
   * incident) is testable on a machine whose own SQLite does have it —
   * which is every real machine this was actually verified on before that
   * incident, which is exactly how it shipped broken. Never set this outside
   * a test.
   */
  forceDisableFts5?: boolean;
  /**
   * Optional disk target for the database plus its WAL, in bytes. When set,
   * the indexer calls pruneToSize() on an interval: once
   * `sizeBytes + walSizeBytes` exceeds this, the oldest ledgers are deleted in
   * chunks until the total fits, then the WAL is checkpointed. Unset means no
   * size-based pruning — the store only prunes when a caller asks it to.
   */
  sizeTargetBytes?: number;
  /**
   * Persist decoded named fields for equality/range filters. Opt-in because it
   * adds per-event decoding and side-table writes.
   */
  typedFieldIndex?: boolean;
  /**
   * `PRAGMA busy_timeout` in milliseconds — how long a connection waits for
   * a write lock held by another connection (e.g. the indexer and the API
   * sharing one file) before giving up with `SQLITE_BUSY`. Defaults to 5000.
   */
  busyTimeoutMs?: number;
  /**
   * SQLite page cache size, forwarded to `PRAGMA cache_size`. Positive values
   * are a page count; negative values are a KiB budget (SQLite's own
   * convention). Defaults to -8000 (~8MB), SQLite's historical default,
   * which is too small for a multi-GB events database doing filtered scans.
   * A larger cache (e.g. -64000 for ~64MB) trades process memory for fewer
   * disk reads on repeated queries.
   */
  cacheSizeKb?: number;
  /**
   * SQLite memory-mapped I/O window, forwarded to `PRAGMA mmap_size`, in
   * bytes. 0 disables mmap. Letting the OS page cache serve reads via mmap
   * can reduce syscall overhead on read-heavy workloads against a large
   * file. Defaults to 0 (disabled) to match prior behavior; set it to the
   * expected database size (or a fixed budget like 256MB) to enable it.
   */
  mmapSizeBytes?: number;
}

const noopLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * SQLite-backed `EventStore`, on Node's built-in `node:sqlite`.
 *
 * Built-in rather than `better-sqlite3` on purpose: no native compilation step,
 * so `npm install` works identically on a laptop, in CI, and in an Alpine
 * container. That is what makes the "zero setup" promise in the README true.
 */
/** Ids per DELETE in `deleteEvents`, well under SQLite's 32 766 bound-parameter ceiling. */
const DELETE_CHUNK = 500;

import { assertTransactionSources, type TransactionSource } from './transaction-sources.js';

export class SqliteEventStore implements EventStore {
  readonly backend = 'sqlite' as const;
  readonly #db: DatabaseSync;
  readonly #path: string;
  readonly #log: Logger;
  readonly #countCacheTtlMs: number;
  readonly #now: () => number;
  readonly #sizeTargetBytes: number | undefined;
  readonly #typedFieldIndex: boolean;
  readonly #readOnly: boolean;
  readonly #countCache = new Map<string, { total: number; expiresAt: number }>();
  readonly #coldCache = new ColdDecodeCache();
  #perContractCache:
    | { value: { perContract: ContractStorageStats[]; perContractComputedAt: string }; expiresAt: number }
    | undefined;
  #statements: Statements | null = null;
  #checkpointTimer: ReturnType<typeof setInterval> | undefined;
  #searchAvailable = false;
  #closed = false;

  constructor(options: SqliteStoreOptions) {
    this.#path = options.path;
    this.#log = options.log ?? noopLogger;
    this.#countCacheTtlMs = options.countCacheTtlMs ?? 2000;
    this.#now = options.now ?? Date.now;
    this.#sizeTargetBytes = options.sizeTargetBytes;
    this.#typedFieldIndex = options.typedFieldIndex ?? false;
    const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
    const readOnly = options.readOnly === true && options.path !== ':memory:';
    this.#readOnly = readOnly;
    if (options.path !== ':memory:' && !readOnly) mkdirSync(dirname(options.path), { recursive: true });
    this.#db = new DatabaseSync(options.path, readOnly ? { readOnly: true } : {});
    try {
      // WAL lets the API read while the indexer writes, which is the whole point
      // of running both against one file. NORMAL trades an fsync per commit for
      // throughput; on a crash the worst case is replaying the last batch, which
      // is already the delivery guarantee we have from Module 1.
      if (options.path !== ':memory:' && !readOnly) this.#db.exec('PRAGMA journal_mode = WAL');
      if (!readOnly) this.#db.exec('PRAGMA synchronous = NORMAL');
      this.#db.exec('PRAGMA foreign_keys = ON');
      // Wait rather than fail when the indexer holds the write lock.
      this.#db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);

      // WAL lets the API read while the indexer writes, which is the whole point
      // of running both against one file. NORMAL trades an fsync per commit for
      // throughput; on a crash the worst case is replaying the last batch, which
      // is already the delivery guarantee we have from Module 1.
      if (options.path !== ':memory:' && !readOnly) this.#db.exec('PRAGMA journal_mode = WAL');
      if (!readOnly) this.#db.exec('PRAGMA synchronous = NORMAL');
      this.#db.exec('PRAGMA foreign_keys = ON');
      // Wait rather than fail when the indexer holds the write lock. Windows
      // releases file locks less eagerly than POSIX, so a reader closing a
      // statement can still briefly block a writer; a generous timeout plus the
      // retry helper below is what keeps that from surfacing as a test failure.
      this.#db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);

      // #404: configurable cache/mmap size for larger databases. Applied to
      // every connection, including read-only ones — a reader scanning a
      // large file benefits from both just as much as the writer.
      const cacheSizeKb = options.cacheSizeKb ?? -8000;
      this.#db.exec(`PRAGMA cache_size = ${cacheSizeKb}`);
      const mmapSizeBytes = options.mmapSizeBytes ?? 0;
      if (mmapSizeBytes > 0) this.#db.exec(`PRAGMA mmap_size = ${mmapSizeBytes}`);

      this.#searchAvailable = options.forceDisableFts5 ? false : this.#hasFts5();
      if (options.migrateOnOpen !== false && !readOnly) this.#migrateSync();
    } catch (error) {
      // A rejected open — a newer schema (#161), a corrupt file — must not
      // leak the connection: the handle keeps the file locked on Windows.
      this.#db.close();
      throw error;
    }

    const defaultInterval = options.path === ':memory:' || readOnly ? 0 : 60_000;
    const checkpointIntervalMs = options.checkpointIntervalMs ?? defaultInterval;
    if (checkpointIntervalMs > 0) {
      // unref(): a scheduled checkpoint must never be the reason a process
      // like `lens doctor` or a short CLI command hangs waiting to exit.
      this.#checkpointTimer = setInterval(() => {
        this.checkpoint('TRUNCATE').catch((error: unknown) => {
          const reason = error instanceof Error ? error.message : String(error);
          this.#log.warn('checkpoint_failed', `periodic WAL checkpoint failed: ${reason}`);
        });
      }, checkpointIntervalMs);
      this.#checkpointTimer.unref();
    }
  }

  get path(): string {
    return this.#path;
  }

  /**
   * The `readOnly` open flag is the guarantee (#158); this guard exists so a
   * write attempt reports the policy ("opened read-only") instead of
   * surfacing SQLite's own error text. `writeProbe` is deliberately exempt —
   * reporting writability is its job.
   */
  #ensureWritable(operation: string): void {
    if (!this.#readOnly) return;
    throw new Error(
      `${operation}() needs to write, but this store was opened read-only (${this.#path}). ` +
        'Open it without `readOnly` to write, or point the writer at a database it owns.',
    );
  }

  /** Whether this connection was opened read-only. */
  get readOnly(): boolean {
    return this.#readOnly;
  }

  async migrate(): Promise<void> {
    this.#ensureWritable('migrate');
    this.#migrateSync();
  }

  async migrateDown(toVersion: number): Promise<number[]> {
    this.#ensureWritable('migrateDown');
    const applied = (
      this.#db.prepare('SELECT version, name FROM schema_migrations ORDER BY version DESC').all() as {
        version: number;
        name: string;
      }[]
    ).filter((m) => m.version > toVersion);

    if (applied.length === 0) return [];

    // Refuse the whole batch up front if any step lacks a `down` — an
    // all-or-nothing check, so a database never ends up part-way through a
    // rollback it cannot finish, wondering which half of its schema it has.
    const byVersion = new Map(MIGRATIONS.map((m) => [m.version, m]));
    const missing = applied.filter((m) => !byVersion.get(m.version)?.down);
    if (missing.length > 0) {
      throw new Error(
        `cannot roll back: migration ${missing[0]!.version} (${missing[0]!.name}) has no down SQL. ` +
          `Nothing was rolled back.`,
      );
    }

    this.#db.exec('BEGIN');
    try {
      for (const { version } of applied) {
        const migration = byVersion.get(version)!;
        this.#db.exec(migration.down!);
        this.#db.prepare('DELETE FROM schema_migrations WHERE version = ?').run(version);
        this.#log.info('migration_rolled_back', `rolled back migration ${version}: ${migration.name}`, {
          version,
          name: migration.name,
        });
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }

    this.#statements = null;
    return applied.map((m) => m.version);
  }

  #migrateSync(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    INTEGER PRIMARY KEY,
        name       TEXT NOT NULL,
        applied_at TEXT NOT NULL
      )
    `);
    const applied = new Set(
      (this.#db.prepare('SELECT version FROM schema_migrations').all() as { version: number }[]).map(
        (r) => r.version,
      ),
    );
    // A database migrated by a newer soroban-lens carries versions this build
    // does not understand; carrying on would read a schema we cannot parse
    // (#161). Report both versions and the remedy, not a SQL error.
    const newestApplied = Math.max(0, ...applied);
    if (newestApplied > LATEST_SCHEMA_VERSION) {
      throw new Error(
        `database schema is v${newestApplied}, but this build only knows migrations up to v${LATEST_SCHEMA_VERSION} — upgrade soroban-lens to open this database`,
      );
    }
    const pending = MIGRATIONS.filter((m) => !applied.has(m.version)).sort(
      (a, b) => a.version - b.version,
    );
    if (pending.length === 0) {
      this.#ensureQuarantineTable();
      return;
    }

    this.#db.exec('BEGIN');
    try {
      for (const migration of pending) {
        if (migration.requiresFts5 && !this.#searchAvailable) {
          // Recorded as applied regardless: retrying this exact check on
          // every future open of a build that will never gain FTS5 achieves
          // nothing except doing the check every time.
          this.#log.warn(
            'migration_skipped',
            `skipped migration ${migration.version} (${migration.name}): this SQLite build has no FTS5. Full-text search (#32) is unavailable; everything else works normally.`,
            { version: migration.version, name: migration.name },
          );
        } else {
          this.#db.exec(migration.up);
          this.#log.info(
            'migration_applied',
            `applied migration ${migration.version}: ${migration.name}`,
            { version: migration.version, name: migration.name },
          );
        }
        this.#db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, new Date().toISOString());
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
    this.#ensureQuarantineTable();
    this.#statements = null;
  }

  /**
   * #375: events whose raw XDR cannot be parsed at all are kept here with the
   * raw payload and the error, so a bad event never blocks its page.
   */
  #ensureQuarantineTable(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS quarantine_events (
        id             TEXT PRIMARY KEY,
        contract_id    TEXT NOT NULL,
        ledger         INTEGER NOT NULL,
        payload        TEXT NOT NULL,
        error          TEXT NOT NULL,
        quarantined_at TEXT NOT NULL
      )
    `);
  }

  #prepared(): Statements {
    this.#statements ??= buildStatements(this.#db);
    return this.#statements;
  }

  async insertEvents(events: RawEventInput[]): Promise<number> {
    this.#ensureWritable('insertEvents');
    this.#ensureQuarantineTable();
    const decoded: LensEvent[] = [];
    const quarantined: { raw: RawEventInput; error: string }[] = [];
    for (const raw of events) {
      try {
        const event = decodeEvent(raw);
        // decodeEvent keeps a partly-readable event (with its decodeError) so
        // it can be re-decoded later. One where nothing parses at all — every
        // topic and the value — carries no usable data: quarantine it.
        const unreadable = (v: { type: string }) => v.type === 'undecodable';
        if (event.decodeError && event.topics.length > 0 && event.topics.every(unreadable) && unreadable(event.value)) {
          throw new Error(event.decodeError);
        }
        decoded.push(event);
      } catch (error) {
        // #375: an event whose raw XDR cannot be parsed at all must not block
        // the page it arrived on. Keep the payload and the error, carry on.
        quarantined.push({ raw, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (quarantined.length > 0) this.#insertQuarantine(quarantined);
    return this.insertDecoded(decoded);
  }

  /**
   * Store raw events that could not be decoded at all, so they are inspectable
   * and replayable later without blocking ingestion of the rest of the page.
   */
  #insertQuarantine(entries: { raw: RawEventInput; error: string }[]): void {
    this.#ensureQuarantineTable();
    const stmt = this.#db.prepare(
      `INSERT OR IGNORE INTO quarantine_events (id, contract_id, ledger, payload, error, quarantined_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const now = new Date().toISOString();
    this.#db.exec('BEGIN');
    try {
      for (const { raw, error } of entries) {
        stmt.run(
          raw.id,
          raw.contractId,
          raw.ledger,
          JSON.stringify({ topic: raw.topic, value: raw.value }),
          error,
          now,
        );
      }
      this.#db.exec('COMMIT');
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }
    this.#log.warn('event_quarantined', `quarantined ${entries.length} undecodable event(s)`, {
      count: entries.length,
    });
  }

  async insertDecoded(events: LensEvent[]): Promise<number> {
    this.#ensureWritable('insertDecoded');
    if (events.length === 0) return 0;
    this.#ensureQuarantineTable();
    const stmt = this.#prepared().insert;
    const timelines = new Map<string, ContractSpecTimeline>();

    // One transaction per batch: an interrupted batch leaves no partial page,
    // and Module 1 replays it on restart.
    //
    // #27 measured this against multi-row VALUES batching and PRAGMA tuning
    // (cache_size, temp_store) at 500k rows, several trials each — see
    // bench/insert-strategies.bench.js. Neither alternative reliably beat a
    // single prepared statement called once per row inside one transaction;
    // the spread between candidates was consistently smaller than one
    // candidate's own run-to-run variance. Left as-is on the strength of that
    // measurement, not assumption.
    this.#db.exec('BEGIN');
    try {
      let inserted = 0;
      const summaryDeltas = new Map<
        string,
        { contractId: string; eventCount: number; firstLedger: number; lastLedger: number; lastSeenAt: string }
      >();
      const insertedEvents: LensEvent[] = [];
      for (const e of events) {
        const result = stmt.run(...insertParams(e));
        const changed = Number(result.changes ?? 0);
        inserted += changed;
        if (changed > 0) insertedEvents.push(e);
        // Only for a row that was actually new: a replayed duplicate is
        // already fully indexed, and re-running extraction on it would be
        // wasted work, not a correctness issue — INSERT OR IGNORE on the
        // composite key absorbs a genuine repeat either way.
        if (changed > 0) {
          const delta = summaryDeltas.get(e.contractId);
          if (delta) {
            delta.eventCount++;
            delta.firstLedger = Math.min(delta.firstLedger, e.ledger);
            delta.lastLedger = Math.max(delta.lastLedger, e.ledger);
            delta.lastSeenAt = delta.lastSeenAt > e.ledgerClosedAt ? delta.lastSeenAt : e.ledgerClosedAt;
          } else {
            summaryDeltas.set(e.contractId, {
              contractId: e.contractId,
              eventCount: 1,
              firstLedger: e.ledger,
              lastLedger: e.ledger,
              lastSeenAt: e.ledgerClosedAt,
            });
          }
          this.#insertAddresses(e.id, e);
          if (this.#typedFieldIndex) {
            // #157: the spec live at this event's ledger, not the newest one.
            let timeline = timelines.get(e.contractId);
            if (!timeline) {
              timeline = this.#specTimeline(e.contractId);
              timelines.set(e.contractId, timeline);
            }
            const fields = decodeTypedFields(timeline.at(e.ledger), e);
            for (const field of fields) {
              this.#prepared().insertTypedField.run(
                e.id,
                field.name,
                field.type,
                field.textValue,
                field.numericValue,
                field.decimalValue === null ? null : encodeSortableDecimal(BigInt(field.decimalValue)),
              );
            }
          }
        }
      }
      const deltas = [...summaryDeltas.values()];
      for (let i = 0; i < deltas.length; i += 5000) {
        const batch = deltas.slice(i, i + 5000);
        const values = batch.map(() => '(?, ?, ?, ?, ?)').join(', ');
        this.#db
          .prepare(
            `INSERT INTO contract_summaries (contract_id, event_count, first_ledger, last_ledger, last_seen_at)
             VALUES ${values}
             ON CONFLICT(contract_id) DO UPDATE SET
               event_count = contract_summaries.event_count + excluded.event_count,
               first_ledger = MIN(contract_summaries.first_ledger, excluded.first_ledger),
               last_ledger = MAX(contract_summaries.last_ledger, excluded.last_ledger),
               last_seen_at = MAX(contract_summaries.last_seen_at, excluded.last_seen_at)`,
          )
          .run(
            ...batch.flatMap((delta) => [
              delta.contractId,
              delta.eventCount,
              delta.firstLedger,
              delta.lastLedger,
              delta.lastSeenAt,
            ]),
          );
      }
      // #395: checksum the raw XDR this batch actually wrote, in the same
      // transaction, so `lens verify` can catch a later disk fault or edit.
      if (insertedEvents.length > 0) {
        this.#db
          .prepare(
            'INSERT INTO insert_batches (event_ids_json, event_count, checksum, created_at) VALUES (?, ?, ?, ?)',
          )
          .run(
            JSON.stringify(insertedEvents.map((e) => e.id)),
            insertedEvents.length,
            batchChecksum(insertedEvents),
            new Date().toISOString(),
          );
      }
      this.#db.exec('COMMIT');
      return inserted;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Extract every address from an event's topics and value, and record where
   * each one appeared. Topics beyond the indexed four still get a position —
   * 'topicN' — because #23 is specifically about finding an address anywhere
   * an event mentions it, and a >4-topic event (real ones exist; see the
   * fixture) is exactly the case a naive "only the indexed topics" version
   * would silently miss.
   */
  #insertAddresses(eventId: string, e: LensEvent): void {
    const stmt = this.#prepared().insertAddress;
    const muxedId = transferToMuxedId(e);
    e.topicsXdr.forEach((topicXdr, i) => {
      const position = `topic${i}`; // topic0..topic3 are indexed; topic4+ still get a position
      for (const address of extractAddresses(topicXdr)) {
        stmt.run(eventId, address, position, i === 2 ? muxedId : null);
      }
    });
    for (const address of extractAddresses(e.valueXdr)) stmt.run(eventId, address, 'value', null);
    // Topics at position 4+ go to the event_topics side table (#164).
    const deep = this.#prepared().insertDeepTopic;
    e.topics.forEach((topic, i) => {
      const key = i >= INDEXED_TOPIC_DEPTH ? topicKey(topic) : null;
      if (key !== null) deep.run(eventId, i, key, topicType(topic));
    });
  }

  /** Every spec the contract has had, for typed-field indexing (#156, #157). */
  #specTimeline(contractId: string): ContractSpecTimeline {
    return ContractSpecTimeline.build(
      this.#readContractSpec(contractId),
      this.#readSpecVersions(contractId),
      (error, wasmHash) => {
        const reason = error instanceof Error ? error.message : String(error);
        this.#log.warn('typed_field_spec_invalid', `could not index typed fields: ${reason}`, {
          contractId,
          ...(wasmHash !== undefined ? { wasmHash } : {}),
        });
      },
    );
  }

  async getEvent(id: string): Promise<LensEvent | null> {
    const row = this.#prepared().byId.get(id) as unknown as EventRow | undefined;
    return row ? rowToEvent(row, this.#coldCache) : null;
  }

  async queryEvents(query: EventQuery): Promise<EventPage> {
    if (query.search && !this.#searchAvailable) {
      throw new Error(
        'search requires the FTS5 SQLite extension, which this build does not have ' +
          '(this is a build-time property of node:sqlite, not something a query can work around). ' +
          'Everything else in this query would have worked fine without `search`.',
      );
    }
    validateTypedSort(query);
    const limit = normaliseLimit(query.limit);
    const order = query.order === 'asc' ? 'ASC' : 'DESC';
    const backward = query.direction === 'backward';
    const where = buildWhere(query);
    const { total, isEstimate } = query.skipTotal
      ? { total: 0, isEstimate: false }
      : this.#countCached(where);
    if (query.sortTypedField !== undefined) {
      return this.#queryByTypedField(query, where, limit, order, total, isEstimate);
    }

    // Keyset pagination. The cursor is an event id; because ids are fixed-width
    // and sort chronologically, a plain string comparison is the whole
    // implementation, and inserts behind the cursor cannot shift a page.
    //
    // "After" a cursor means greater in ASC order and smaller in DESC order.
    // Paging backward scans from the cursor against `order` and flips the rows
    // back afterwards, so the page still reads in `order`.
    const afterOp = order === 'DESC' ? '<' : '>';
    const beforeOp = order === 'DESC' ? '>' : '<';
    const scanOrder = backward ? (order === 'DESC' ? 'ASC' : 'DESC') : order;
    const keyset = query.cursor
      ? `${where.clause ? 'AND' : 'WHERE'} id ${backward ? beforeOp : afterOp} ?`
      : '';
    const rows = this.#db
      .prepare(
        `SELECT * FROM events ${where.clause} ${keyset} ORDER BY id ${scanOrder} LIMIT ?`,
      )
      .all(...where.values, ...(query.cursor ? [query.cursor] : []), limit + 1) as unknown as EventRow[];

    const hasMore = rows.length > limit;
    const scanned = hasMore ? rows.slice(0, limit) : rows;
    const page = backward ? scanned.reverse() : scanned;
    const first = page[0]?.id;
    const last = page.at(-1)?.id;

    // The side the scan was heading towards is known from the extra row; the
    // side it came from needs one cheap indexed probe for a row beyond the page.
    const nextCursor = backward
      ? last !== undefined && this.#existsBeyond(where, afterOp, last)
        ? last
        : null
      : hasMore
        ? (last ?? null)
        : null;
    const prevCursor = backward
      ? hasMore
        ? (first ?? null)
        : null
      : first !== undefined && this.#existsBeyond(where, beforeOp, first)
        ? first
        : null;

    return {
      events: page.map((row) => rowToEvent(row, this.#coldCache)),
      nextCursor,
      prevCursor,
      total,
      ...(isEstimate ? { totalIsEstimate: true as const } : {}),
    };
  }

  /**
   * #398: a page ordered by one typed field, then by event id for ties. Driven
   * from typed_event_fields so the (field_name, value, event_id) index serves
   * both the filter and the ORDER BY; the cursor is the last (value, id).
   */
  #queryByTypedField(
    query: EventQuery,
    where: { clause: string; values: SqlParam[] },
    limit: number,
    order: 'ASC' | 'DESC',
    total: number,
    isEstimate: boolean,
  ): EventPage {
    const numeric = typedSortIsNumeric(query);
    const column = numeric ? 'f.numeric_value' : 'f.text_value';
    const conditions = where.clause ? [where.clause.replace(/^\s*WHERE\s+/i, '')] : [];
    const values: SqlParam[] = [...where.values];
    conditions.push('f.field_name = ?');
    values.push(query.sortTypedField as string);
    if (numeric) conditions.push('f.numeric_value IS NOT NULL');
    if (query.cursor) {
      const cursor = decodeTypedSortCursor(query.cursor, numeric);
      const op = order === 'DESC' ? '<' : '>';
      conditions.push(`(${column}, f.event_id) ${op} (?, ?)`);
      values.push(numeric ? BigInt(cursor.value) : cursor.value, cursor.id);
    }
    const rows = this.#db
      .prepare(
        `SELECT e.*, CAST(${column} AS TEXT) AS sort_value
         FROM typed_event_fields f JOIN events e ON e.id = f.event_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY ${column} ${order}, f.event_id ${order}
         LIMIT ?`,
      )
      .all(...values, limit + 1) as unknown as (EventRow & { sort_value: string })[];
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page.at(-1);
    return {
      events: page.map((row) => rowToEvent(row, this.#coldCache)),
      nextCursor: hasMore && last ? encodeTypedSortCursor(last.sort_value, last.id) : null,
      prevCursor: null,
      total,
      ...(isEstimate ? { totalIsEstimate: true as const } : {}),
    };
  }

  /** Whether any row matching `where` lies on the `op` side of `id`. */
  #existsBeyond(where: { clause: string; values: SqlParam[] }, op: '<' | '>', id: string): boolean {
    const row = this.#db
      .prepare(`SELECT 1 FROM events ${where.clause} ${where.clause ? 'AND' : 'WHERE'} id ${op} ? LIMIT 1`)
      .get(...where.values, id);
    return row !== undefined;
  }

  async getLatestEventId(): Promise<string | null> {
    const row = this.#db.prepare('SELECT MAX(id) AS id FROM events').get() as unknown as
      | { id: string | null }
      | undefined;
    return row?.id ?? null;
  }

  /**
   * Cache key is the WHERE clause text plus its bound values — order, limit
   * and cursor never affect a count, so they are deliberately excluded and
   * two pages of the same filter share one cache entry.
   */
  #countCached(where: { clause: string; values: SqlParam[] }): { total: number; isEstimate: boolean } {
    const key = `${where.clause}\u0000${JSON.stringify(where.values)}`;
    if (this.#countCacheTtlMs > 0) {
      const cached = this.#countCache.get(key);
      if (cached && cached.expiresAt > this.#now()) {
        return { total: cached.total, isEstimate: true };
      }
    }

    const row = this.#db
      .prepare(`SELECT COUNT(*) AS n FROM events ${where.clause}`)
      .get(...where.values) as { n: number };

    if (this.#countCacheTtlMs > 0) {
      this.#countCache.set(key, { total: row.n, expiresAt: this.#now() + this.#countCacheTtlMs });
    }
    return { total: row.n, isEstimate: false };
  }

  async listContracts(limit = 100): Promise<ContractSummary[]> {
    const rows = this.#db
      .prepare(
        `SELECT contract_id,
                event_count,
                first_ledger,
                last_ledger,
                last_seen_at
         FROM contract_summaries
         WHERE contract_id NOT IN (SELECT contract_id FROM hidden_contracts)
         ORDER BY last_ledger DESC
         LIMIT ?`,
      )
      .all(normaliseLimit(limit)) as {
      contract_id: string;
      event_count: number;
      first_ledger: number;
      last_ledger: number;
      last_seen_at: string;
    }[];

    return rows.map((r) => ({
      contractId: r.contract_id,
      eventCount: r.event_count,
      firstLedger: r.first_ledger,
      lastLedger: r.last_ledger,
      lastSeenAt: r.last_seen_at,
    }));
  }

  async listContractsPage(limit = 100, cursor?: string): Promise<ContractPage> {
    const size = normaliseLimit(limit);
    const c = cursor ? decodeContractCursor(cursor) : undefined;
    const snapshot =
      c?.snapshot ??
      ((this.#db.prepare('SELECT COALESCE(MAX(ledger), 0) AS m FROM events').get() as { m: number }).m);
    const rows = this.#db
      .prepare(
        `WITH snapshot(s) AS (VALUES (?)),
         affected AS (
           SELECT contract_id FROM contract_summaries
            WHERE last_ledger > (SELECT s FROM snapshot)
         ),
         snapshot_summaries AS (
           SELECT contract_id, event_count, first_ledger, last_ledger, last_seen_at
             FROM contract_summaries
            WHERE last_ledger <= (SELECT s FROM snapshot)
           UNION ALL
           SELECT e.contract_id, COUNT(*), MIN(e.ledger), MAX(e.ledger), MAX(e.ledger_closed_at)
             FROM events e
             JOIN affected a ON a.contract_id = e.contract_id
            WHERE e.ledger <= (SELECT s FROM snapshot)
            GROUP BY e.contract_id
         )
         SELECT contract_id, event_count, first_ledger, last_ledger, last_seen_at
           FROM snapshot_summaries
          WHERE contract_id NOT IN (SELECT contract_id FROM hidden_contracts)
         ${c ? 'AND (last_ledger < ? OR (last_ledger = ? AND contract_id > ?))' : ''}
         ORDER BY last_ledger DESC, contract_id ASC
         LIMIT ?`,
      )
      .all(snapshot, ...(c ? [c.lastLedger, c.lastLedger, c.contractId] : []), size + 1) as {
      contract_id: string;
      event_count: number;
      first_ledger: number;
      last_ledger: number;
      last_seen_at: string;
    }[];
    const page = rows.slice(0, size).map((r) => ({
      contractId: r.contract_id,
      eventCount: r.event_count,
      firstLedger: r.first_ledger,
      lastLedger: r.last_ledger,
      lastSeenAt: r.last_seen_at,
    }));
    const last = page[page.length - 1];
    return {
      contracts: page,
      nextCursor:
        rows.length > size && last
          ? encodeContractCursor({ snapshot, lastLedger: last.lastLedger, contractId: last.contractId })
          : null,
    };
  }

  async summarizeAddress(address: string): Promise<AddressContractSummary[]> {
    const muxedAddress = parseMuxedAddress(address);
    const rows = this.#db
      .prepare(
        `SELECT e.contract_id AS contract_id,
                COUNT(DISTINCT e.id) AS event_count,
                MIN(e.ledger) AS first_ledger,
                MAX(e.ledger) AS last_ledger
         FROM event_addresses a JOIN events e ON e.id = a.event_id
         WHERE a.address = ? ${muxedAddress ? 'AND a.muxed_id = ?' : ''}
         GROUP BY e.contract_id
         ORDER BY event_count DESC, e.contract_id ASC`,
      )
      .all(...(muxedAddress ? [muxedAddress.baseAddress, muxedAddress.muxedId] : [address])) as {
      contract_id: string;
      event_count: number;
      first_ledger: number;
      last_ledger: number;
    }[];
    return rows.map((r) => ({
      contractId: r.contract_id,
      eventCount: r.event_count,
      firstLedger: r.first_ledger,
      lastLedger: r.last_ledger,
    }));
  }

  async listTopAddresses(
    contractId: string,
    field: string,
    limit?: number,
  ): Promise<{ address: string; count: number }[]> {
    const normalizedLimit = normaliseLimit(limit ?? 50);
    const column = field;
    const validFields = ['topic0', 'topic1', 'topic2', 'topic3', 'value'];
    if (!validFields.includes(field)) {
      throw new RangeError(
        `'field' must be one of ${validFields.join(', ')}, got "${field}".`,
      );
    }
    const rows = this.#db
      .prepare(
        `SELECT ${column} AS address, COUNT(*) AS count
         FROM events
         WHERE contract_id = ? AND ${column} IS NOT NULL
         GROUP BY ${column}
         ORDER BY count DESC
         LIMIT ?`,
      )
      .all(contractId, normalizedLimit) as { address: string; count: number }[];
    return rows.map((r) => ({ address: r.address, count: r.count }));
  }

  async listTopics(
    contractId: string,
    options: number | ListTopicsOptions = {},
  ): Promise<{ topic: string; count: number }[]> {
    // A bare number is the old signature's `limit`; the object form also
    // names the topic position (#153).
    const { position = 0, limit = 50 } = typeof options === 'number' ? { limit: options } : options;
    const column = TOPIC_COLUMNS[position];
    if (column === undefined || !Number.isInteger(position)) {
      throw new RangeError(`listTopics position must be an integer 0-${INDEXED_TOPIC_DEPTH - 1}, got ${position}`);
    }
    // `column` comes from TOPIC_COLUMNS, never from the caller, so the
    // interpolated name cannot be an injection vector.
    const rows = this.#db
      .prepare(
        `SELECT ${column} AS topic, COUNT(*) AS count
         FROM events
         WHERE contract_id = ? AND ${column} IS NOT NULL
         GROUP BY ${column}
         ORDER BY count DESC
         LIMIT ?`,
      )
      .all(contractId, normaliseLimit(limit)) as { topic: string; count: number }[];
    return rows.map((r) => ({ topic: r.topic, count: r.count }));
  }

  async countByTopic(limit = 50): Promise<TopicCount[]> {
    const rows = this.#db
      .prepare(
        // #400: summed from the daily rollup rather than recounted from events.
        `SELECT topic, SUM(event_count) AS count
         FROM event_daily_counts
         WHERE topic <> ''
         GROUP BY topic
         ORDER BY count DESC, topic ASC
         LIMIT ?`,
      )
      .all(normaliseLimit(limit)) as { topic: string; count: number }[];
    return rows.map((r) => ({ topic: r.topic, count: r.count }));
  }

  async getLedgerSummary(sequence: number): Promise<{ ledger: number; closedAt: string; eventCount: number } | null> {
    const row = this.#db
      .prepare(
        `SELECT ledger, MIN(ledger_closed_at) AS closed_at, COUNT(*) AS event_count
         FROM events WHERE ledger = ?`,
      )
      .get(sequence) as { ledger: number; closed_at: string | null; event_count: number } | undefined;
    if (!row || row.event_count === 0 || row.closed_at === null) return null;
    return { ledger: row.ledger, closedAt: row.closed_at, eventCount: row.event_count };
  }

  async countByTimeBucket(query: EventQuery, bucket: TimeBucket): Promise<TimeBucketCount[]> {
    const width = BUCKET_SECONDS[bucket];
    const rollup = bucket === 'day' ? rollupFilter(query) : null;
    if (rollup) return this.#countByDayFromRollup(rollup);
    const where = buildWhere(query);
    const rows = this.#db
      .prepare(
        `SELECT (closed_at_unix / ${width}) * ${width} AS start,
                COUNT(*) AS count, MIN(ledger) AS first_ledger, MAX(ledger) AS last_ledger
         FROM events
         ${where.clause}
         GROUP BY start
         ORDER BY start ASC`,
      )
      .all(...where.values) as {
        start: number;
        count: number;
        first_ledger: number;
        last_ledger: number;
      }[];
    return rows.map((r) => ({
      start: r.start,
      count: r.count,
      firstLedger: r.first_ledger,
      lastLedger: r.last_ledger,
    }));
  }

  /** #400: day buckets read from event_daily_counts instead of the events table. */
  #countByDayFromRollup(filter: { contractIds: string[] | null; topic: string | null }): TimeBucketCount[] {
    const conditions: string[] = [];
    const values: SqlParam[] = [];
    if (filter.contractIds !== null) {
      if (filter.contractIds.length === 0) return [];
      conditions.push(`contract_id IN (${filter.contractIds.map(() => '?').join(', ')})`);
      values.push(...filter.contractIds);
    } else {
      conditions.push('contract_id NOT IN (SELECT contract_id FROM hidden_contracts)');
    }
    if (filter.topic !== null) {
      conditions.push('topic = ?');
      values.push(filter.topic);
    }
    const rows = this.#db
      .prepare(
        `SELECT day * ${ROLLUP_DAY_SECONDS} AS start, SUM(event_count) AS count,
                MIN(first_ledger) AS first_ledger, MAX(last_ledger) AS last_ledger
         FROM event_daily_counts
         ${conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''}
         GROUP BY day
         ORDER BY day ASC`,
      )
      .all(...values) as { start: number; count: number; first_ledger: number; last_ledger: number }[];
    return rows.map((r) => ({
      start: r.start,
      count: r.count,
      firstLedger: r.first_ledger,
      lastLedger: r.last_ledger,
    }));
  }

  /**
   * #399: the most common values of one typed field for one contract and
   * event name, with counts. Capped at MAX_TYPED_FIELD_VALUES_LIMIT per page
   * and paged by (count, value).
   */
  async listTypedFieldValues(query: TypedFieldValuesQuery): Promise<TypedFieldValuesPage> {
    validateTypedFieldValuesQuery(query);
    const limit = typedFieldValuesLimit(query.limit);
    const values: SqlParam[] = [query.contractId, query.eventName, query.field];
    let having = '';
    if (query.cursor) {
      const cursor = decodeValuesCursor(query.cursor);
      having = 'HAVING COUNT(*) < ? OR (COUNT(*) = ? AND f.text_value > ?)';
      values.push(cursor.count, cursor.count, cursor.value);
    }
    const rows = this.#db
      .prepare(
        `SELECT f.text_value AS value, COUNT(*) AS count
         FROM typed_event_fields f JOIN events e ON e.id = f.event_id
         WHERE e.contract_id = ? AND e.topic0 = ? AND f.field_name = ?
         GROUP BY f.text_value
         ${having}
         ORDER BY count DESC, value ASC
         LIMIT ?`,
      )
      .all(...values, limit + 1) as { value: string; count: number }[];
    const hasMore = rows.length > limit;
    const page = (hasMore ? rows.slice(0, limit) : rows).map((r) => ({ value: r.value, count: Number(r.count) }));
    const last = page.at(-1);
    return { values: page, nextCursor: hasMore && last ? encodeValuesCursor(last.count, last.value) : null };
  }

  /** #389: hide a contract from lists and default queries. Its rows are kept. Returns false if already hidden. */
  async hideContract(contractId: string): Promise<boolean> {
    this.#ensureWritable('hideContract');
    if (!contractId) throw new RangeError('contractId is required');
    const result = this.#db
      .prepare('INSERT OR IGNORE INTO hidden_contracts (contract_id, hidden_at) VALUES (?, ?)')
      .run(contractId, new Date(this.#now()).toISOString());
    this.#countCache.clear();
    return Number(result.changes) > 0;
  }

  /** #389: undo hideContract. Returns false if it was not hidden. */
  async unhideContract(contractId: string): Promise<boolean> {
    this.#ensureWritable('unhideContract');
    const result = this.#db.prepare('DELETE FROM hidden_contracts WHERE contract_id = ?').run(contractId);
    this.#countCache.clear();
    return Number(result.changes) > 0;
  }

  async listHiddenContracts(): Promise<{ contractId: string; hiddenAt: string }[]> {
    const rows = this.#db
      .prepare('SELECT contract_id, hidden_at FROM hidden_contracts ORDER BY contract_id')
      .all() as { contract_id: string; hidden_at: string }[];
    return rows.map((r) => ({ contractId: r.contract_id, hiddenAt: r.hidden_at }));
  }

  /** #400: the rollup rows, optionally for one contract, oldest day first. */
  async listDailyRollup(contractId?: string): Promise<DailyRollupRow[]> {
    const rows = this.#db
      .prepare(
        `SELECT contract_id, topic, day, event_count, first_ledger, last_ledger
         FROM event_daily_counts
         ${contractId !== undefined ? 'WHERE contract_id = ?' : ''}
         ORDER BY contract_id, topic, day`,
      )
      .all(...(contractId !== undefined ? [contractId] : [])) as {
      contract_id: string;
      topic: string;
      day: number;
      event_count: number;
      first_ledger: number;
      last_ledger: number;
    }[];
    return rows.map((r) => ({
      contractId: r.contract_id,
      topic: r.topic,
      day: r.day,
      count: r.event_count,
      firstLedger: r.first_ledger,
      lastLedger: r.last_ledger,
    }));
  }

  /** #400: recompute the whole rollup from the events table. Returns the row count. */
  async rebuildDailyRollup(): Promise<number> {
    this.#ensureWritable('rebuildDailyRollup');
    this.#db.exec('BEGIN');
    try {
      this.#db.exec('DELETE FROM event_daily_counts');
      this.#db.exec(
        `INSERT INTO event_daily_counts (contract_id, topic, day, event_count, first_ledger, last_ledger)
         SELECT contract_id, COALESCE(topic0, ''), closed_at_unix / ${ROLLUP_DAY_SECONDS}, COUNT(*), MIN(ledger), MAX(ledger)
           FROM events
          GROUP BY contract_id, COALESCE(topic0, ''), closed_at_unix / ${ROLLUP_DAY_SECONDS}`,
      );
      const row = this.#db.prepare('SELECT COUNT(*) AS n FROM event_daily_counts').get() as { n: number };
      this.#db.exec('COMMIT');
      return row.n;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  async aggregateTypedField(
    query: EventQuery,
    fieldName: string,
    op: AggregateOp,
    bucket?: TimeBucket,
  ): Promise<AggregateResult> {
    // Build the event-level WHERE clause without any typed-field constraint,
    // because `typedField` here names the field being aggregated, not a filter.
    const { clause, values } = buildWhere({
      ...query,
      typedField: undefined,
      typedValue: undefined,
      typedGt: undefined,
      typedGte: undefined,
      typedLt: undefined,
      typedLte: undefined,
    });

    // field_name is an extra bound value, appended after the query's own values.
    values.push(fieldName);
    const join = 'FROM typed_event_fields tef JOIN events e ON e.id = tef.event_id';
    const whereSql = clause
      ? `WHERE tef.field_name = ? AND ${clause.slice(7)}`
      : `WHERE tef.field_name = ?`;

    if (op === 'count') {
      const row = this.#db
        .prepare(`SELECT COUNT(*) AS n ${join} ${whereSql}`)
        .get(...values) as { n: number };
      return { op, typedField: fieldName, ...(bucket ? { bucket } : {}), value: String(row.n) };
    }

    const select = bucket
      ? `SELECT tef.text_value AS v, (e.closed_at_unix / ${BUCKET_SECONDS[bucket]}) * ${BUCKET_SECONDS[bucket]} AS start`
      : `SELECT tef.text_value AS v`;
    const rows = this.#db
      .prepare(`${select} ${join} ${whereSql} ORDER BY e.id`)
      .all(...values) as { v: string | null; start?: number }[];

    const byBucket = new Map<number, string[]>();
    const all: string[] = [];
    for (const row of rows) {
      const v = row.v;
      if (v === null || v === '') continue;
      if (!/^-?(?:0|[1-9]\d*)$/.test(v)) continue;
      if (bucket !== undefined) {
        const start = row.start!;
        const arr = byBucket.get(start);
        if (arr) arr.push(v);
        else byBucket.set(start, [v]);
      } else {
        all.push(v);
      }
    }

    const compute = (values: string[]): string => {
      const bigs = values.map((v) => BigInt(v));
      switch (op) {
        case 'sum':
          return bigs.reduce((a, b) => a + b, 0n).toString();
        case 'min':
          return bigs.reduce((a, b) => (b < a ? b : a), bigs[0]!).toString();
        case 'max':
          return bigs.reduce((a, b) => (b > a ? b : a), bigs[0]!).toString();
        case 'avg': {
          const sum = bigs.reduce((a, b) => a + b, 0n);
          return divideDecimal(sum, BigInt(values.length));
        }
      }
    };

    if (bucket !== undefined) {
      const buckets: { start: number; value: string }[] = [];
      for (const [start, values] of [...byBucket.entries()].sort((a, b) => a[0] - b[0])) {
        buckets.push({ start, value: compute(values) });
      }
      return { op, typedField: fieldName, bucket, buckets };
    }

    if (all.length === 0) {
      return { op, typedField: fieldName, ...(bucket ? { bucket } : {}), value: '0' };
    }
    return { op, typedField: fieldName, ...(bucket ? { bucket } : {}), value: compute(all) };
  }

  /**
   * Bytes on disk for the database and its write-ahead log.
   *
   * Read from the filesystem rather than `page_count * page_size`, because the
   * issue's bar is "matches du", and SQLite's own page maths excludes the WAL
   * and any free pages the file still occupies.
   */
  #sizes(): { sizeBytes: number | null; walSizeBytes: number | null } {
    if (this.#path === ':memory:') return { sizeBytes: null, walSizeBytes: null };
    return { sizeBytes: fileSize(this.#path), walSizeBytes: fileSize(`${this.#path}-wal`) };
  }

  async getStats(options: StoreStatsOptions = {}): Promise<StoreStats> {
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS event_count,
                COUNT(DISTINCT contract_id) AS contract_count,
                MIN(ledger) AS min_ledger,
                MAX(ledger) AS max_ledger,
                COUNT(decode_error) AS decode_error_count
         FROM events`,
      )
      .get() as {
      event_count: number;
      contract_count: number;
      min_ledger: number | null;
      max_ledger: number | null;
      decode_error_count: number;
    };
    const version = this.#db
      .prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations')
      .get() as { v: number };
    let quarantineCount = 0;
    try {
      quarantineCount = (
        this.#db.prepare('SELECT COUNT(*) AS n FROM quarantine_events').get() as { n: number }
      ).n;
    } catch {
      // A database that has not been migrated yet has no quarantine table.
      quarantineCount = 0;
    }

    // Sample the most recent rows rather than every row: decompressing the
    // whole table on every `getStats()` call would make the one cheap
    // diagnostic query in this method an O(n) scan.
    const sample = this.#db
      .prepare('SELECT value_xdr, topics_xdr_json FROM events ORDER BY id DESC LIMIT 500')
      .all() as Array<{ value_xdr: string | Uint8Array; topics_xdr_json: string | Uint8Array }>;
    const xdrValues: Array<string | Uint8Array> = [];
    for (const r of sample) {
      xdrValues.push(r.value_xdr, r.topics_xdr_json);
    }

    return {
      eventCount: row.event_count,
      contractCount: row.contract_count,
      minLedger: row.min_ledger,
      maxLedger: row.max_ledger,
      schemaVersion: version.v,
      decodeErrorCount: row.decode_error_count,
      quarantineCount,
      xdrCompressionRatio: compressionRatioOf(xdrValues),
      ...this.#sizes(),
      ...(options.perContract ? this.#perContractStats() : {}),
    };
  }

  /**
   * In-memory cache of `getContractSpec` lookups (#195). Spec records are
   * read far more often than they change — every typed-field decode call
   * goes through `getContractSpec` — so caching them avoids a round trip to
   * SQLite on the hot decode path. Invalidated eagerly by `saveContractSpec`,
   * never left to go stale.
   */
  #specCache = new Map<string, ContractSpecRecord | null>();

  /** #387: one grouped scan over events, cached for PER_CONTRACT_STATS_TTL_MS. */
  #perContractStats(): { perContract: ContractStorageStats[]; perContractComputedAt: string } {
    const now = this.#now();
    if (this.#perContractCache && this.#perContractCache.expiresAt > now) return this.#perContractCache.value;
    const rows = this.#db
      .prepare(
        `SELECT contract_id, COUNT(*) AS event_count,
                SUM(length(CAST(topics_xdr_json AS BLOB)) + length(CAST(value_xdr AS BLOB))
                    + length(CAST(topics_json AS BLOB)) + length(CAST(value_json AS BLOB))) AS approx_bytes
         FROM events
         GROUP BY contract_id
         ORDER BY approx_bytes DESC, contract_id ASC
         LIMIT ?`,
      )
      .all(PER_CONTRACT_STATS_LIMIT) as { contract_id: string; event_count: number; approx_bytes: number }[];
    const value = {
      perContract: rows.map((r) => ({
        contractId: r.contract_id,
        eventCount: Number(r.event_count),
        approxBytes: Number(r.approx_bytes),
      })),
      perContractComputedAt: new Date(now).toISOString(),
    };
    this.#perContractCache = { value, expiresAt: now + PER_CONTRACT_STATS_TTL_MS };
    return value;
  }

  /** #386: VACUUM and truncate the WAL so the file on disk shrinks. */
  async vacuum(): Promise<VacuumResult> {
    this.#ensureWritable('vacuum');
    const size = (): number | null => {
      const { sizeBytes, walSizeBytes } = this.#sizes();
      return sizeBytes === null ? null : sizeBytes + (walSizeBytes ?? 0);
    };
    const beforeBytes = size();
    if (this.#path !== ':memory:') {
      this.#db.exec('VACUUM');
      this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }
    this.#perContractCache = undefined;
    return { beforeBytes, afterBytes: size() };
  }

  async saveContractSpec(record: ContractSpecRecord): Promise<void> {
    this.#ensureWritable('saveContractSpec');
    this.#specCache.delete(record.contractId);
    this.#db.exec('BEGIN');
    try {
      // #157: a Wasm spec joins the contract's history first; the current
      // record moves only when this Wasm is now the contract's newest.
      const isCurrent = isVersionedSpec(record) ? this.#saveSpecVersion(record) : true;
      if (isCurrent) {
        this.#db
          .prepare(
            `INSERT INTO contract_specs (contract_id, source, wasm_hash, entries_xdr, event_count, error, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(contract_id) DO UPDATE SET source = excluded.source,
                                                  wasm_hash = excluded.wasm_hash,
                                                  entries_xdr = excluded.entries_xdr,
                                                  event_count = excluded.event_count,
                                                  error = excluded.error,
                                                  fetched_at = excluded.fetched_at`,
          )
          .run(
            record.contractId,
            record.source,
            record.wasmHash ?? null,
            JSON.stringify(record.entriesXdr),
            record.eventCount,
            record.error ?? null,
            record.fetchedAt,
          );
      }
      if (this.#typedFieldIndex) {
        // Backfill (#156) with each event's own version (#157): a new spec
        // can change which fields older events have, so every row of the
        // contract is re-read rather than only the new version's range.
        const timeline = this.#specTimeline(record.contractId);
        this.#db
          .prepare(
            'DELETE FROM typed_event_fields WHERE event_id IN (SELECT id FROM events WHERE contract_id = ?)',
          )
          .run(record.contractId);
        if (timeline.hasDecoder()) {
          const rows = this.#db
            .prepare('SELECT * FROM events WHERE contract_id = ?')
            .all(record.contractId) as unknown as EventRow[];
          for (const row of rows) {
            const event = rowToEvent(row, this.#coldCache);
            for (const field of decodeTypedFields(timeline.at(event.ledger), event)) {
              this.#prepared().insertTypedField.run(
                event.id,
                field.name,
                field.type,
                field.textValue,
                field.numericValue,
                field.decimalValue === null ? null : encodeSortableDecimal(BigInt(field.decimalValue)),
              );
            }
          }
        }
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Store a Wasm's spec by hash and place it in the contract's history (see
   * `EventStore.saveContractSpec` for where a new version starts). Runs inside
   * the caller's transaction. Returns whether this Wasm is now the contract's
   * newest version.
   */
  #saveSpecVersion(record: ContractSpecRecord & { wasmHash: string }): boolean {
    this.#db
      .prepare(
        `INSERT INTO wasm_specs (wasm_hash, entries_xdr, event_count, fetched_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(wasm_hash) DO UPDATE SET entries_xdr = excluded.entries_xdr,
                                              event_count = excluded.event_count`,
      )
      .run(record.wasmHash, JSON.stringify(record.entriesXdr), record.eventCount, record.fetchedAt);

    const versions = this.#storedSpecVersions(record.contractId);
    const plan = planSpecVersion(versions, record.wasmHash, record.fromLedger);
    if (plan !== 'unchanged') {
      const fromLedger =
        plan === 'upgrade'
          ? upgradeStartLedger(
              versions,
              this.#upgradeEventLedger(record.contractId, record.wasmHash),
              this.#lastEventLedger(record.contractId),
            )
          : plan;
      this.#db
        .prepare(
          `INSERT INTO contract_spec_versions (contract_id, from_ledger, wasm_hash) VALUES (?, ?, ?)
           ON CONFLICT(contract_id, from_ledger) DO UPDATE SET wasm_hash = excluded.wasm_hash`,
        )
        .run(record.contractId, fromLedger, record.wasmHash);
      const remove = this.#db.prepare('DELETE FROM contract_spec_versions WHERE contract_id = ? AND from_ledger = ?');
      for (const redundant of redundantSpecVersions(this.#storedSpecVersions(record.contractId))) {
        remove.run(record.contractId, redundant);
      }
    }
    return this.#storedSpecVersions(record.contractId).at(-1)?.wasmHash === record.wasmHash;
  }

  #storedSpecVersions(contractId: string): StoredSpecVersion[] {
    const rows = this.#db
      .prepare('SELECT from_ledger, wasm_hash FROM contract_spec_versions WHERE contract_id = ? ORDER BY from_ledger')
      .all(contractId) as { from_ledger: number; wasm_hash: string }[];
    return rows.map((row) => ({ fromLedger: Number(row.from_ledger), wasmHash: row.wasm_hash }));
  }

  /** The ledger of a stored `executable_update` event that switched the contract to `wasmHash`. */
  #upgradeEventLedger(contractId: string, wasmHash: string): number | null {
    const rows = this.#db
      .prepare(
        `SELECT * FROM events
         WHERE contract_id = ? AND type = 'system' AND topic0 = 'executable_update'
         ORDER BY id DESC`,
      )
      .all(contractId) as unknown as EventRow[];
    for (const row of rows) {
      const event = rowToEvent(row);
      if (executableUpdateWasmHash(event) === wasmHash) return event.ledger;
    }
    return null;
  }

  #lastEventLedger(contractId: string): number | null {
    const row = this.#db
      .prepare('SELECT last_ledger FROM contract_summaries WHERE contract_id = ?')
      .get(contractId) as { last_ledger: number } | undefined;
    return row ? Number(row.last_ledger) : null;
  }

  async getContractSpec(contractId: string): Promise<ContractSpecRecord | null> {
    return this.#readContractSpec(contractId);
  }

  #readContractSpec(contractId: string): ContractSpecRecord | null {
    // A read-only connection (a pooled read worker) never sees the writer's
    // saves, so it could not invalidate a cached entry: read through instead.
    if (!this.#readOnly && this.#specCache.has(contractId)) {
      return this.#specCache.get(contractId) ?? null;
    }
    const row = this.#db.prepare('SELECT * FROM contract_specs WHERE contract_id = ?').get(contractId) as
      | SpecRow
      | undefined;
    const result = row ? { ...specSummary(row), entriesXdr: JSON.parse(row.entries_xdr) as string[] } : null;
    if (!this.#readOnly) this.#specCache.set(contractId, result);
    return result;
  }

  async listContractSpecVersions(contractId: string): Promise<ContractSpecVersion[]> {
    return this.#readSpecVersions(contractId);
  }

  #readSpecVersions(contractId: string): ContractSpecVersion[] {
    const rows = this.#db
      .prepare(
        `SELECT v.contract_id, v.from_ledger, v.wasm_hash, w.entries_xdr, w.event_count, w.fetched_at
         FROM contract_spec_versions v
         JOIN wasm_specs w ON w.wasm_hash = v.wasm_hash
         WHERE v.contract_id = ?
         ORDER BY v.from_ledger`,
      )
      .all(contractId) as unknown as Parameters<typeof specVersionFromRow>[0][];
    return rows.map(specVersionFromRow);
  }

  async listContractSpecs(): Promise<Omit<ContractSpecRecord, 'entriesXdr'>[]> {
    const rows = this.#db
      .prepare(
        `SELECT contract_id, source, wasm_hash, event_count, error, fetched_at
         FROM contract_specs ORDER BY contract_id`,
      )
      .all() as Omit<SpecRow, 'entries_xdr'>[];
    return rows.map(specSummary);
  }

  /** Short, shareable id: 6 base64url chars. Retries on collision. */
  #newQueryId(): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = randomBytes(4).toString('base64url');
      const taken = this.#db.prepare('SELECT 1 FROM saved_queries WHERE id = ?').get(id);
      if (!taken) return id;
    }
    throw new Error('saved_queries: could not allocate a short id after 8 attempts');
  }

  async saveQuery(query: EventQuery): Promise<string> {
    this.#ensureWritable('saveQuery');
    const id = this.#newQueryId();
    this.#db
      .prepare(
        `INSERT INTO saved_queries (id, query_json, created_at) VALUES (?, ?, ?)`,
      )
      .run(id, JSON.stringify(query), new Date().toISOString());
    return id;
  }

  async getQuery(id: string): Promise<SavedQuery | null> {
    const row = this.#db
      .prepare('SELECT id, query_json, created_at FROM saved_queries WHERE id = ?')
      .get(id) as { id: string; query_json: string; created_at: string } | undefined;
    return row ? { id: row.id, query: JSON.parse(row.query_json) as EventQuery, createdAt: row.created_at } : null;
  }

  async listQueries(): Promise<SavedQuery[]> {
    const rows = this.#db
      .prepare('SELECT id, query_json, created_at FROM saved_queries ORDER BY created_at DESC')
      .all() as { id: string; query_json: string; created_at: string }[];
    return rows.map((row) => ({
      id: row.id,
      query: JSON.parse(row.query_json) as EventQuery,
      createdAt: row.created_at,
    }));
  }

  async saveTransaction(record: TransactionRecord): Promise<void> {
    this.#ensureWritable('saveTransaction');
    this.#db
      .prepare(
        `INSERT INTO transactions (tx_hash, ledger, fee_charged, resource_fee, instructions, disk_read_bytes, write_bytes, result_meta_xdr, captured_at, decode_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tx_hash) DO UPDATE SET ledger = excluded.ledger,
                                             fee_charged = excluded.fee_charged,
                                             resource_fee = excluded.resource_fee,
                                             instructions = excluded.instructions,
                                             disk_read_bytes = excluded.disk_read_bytes,
                                             write_bytes = excluded.write_bytes,
                                             result_meta_xdr = excluded.result_meta_xdr,
                                             captured_at = excluded.captured_at,
                                             decode_error = excluded.decode_error`,
      )
      .run(
        record.txHash,
        record.ledger,
        record.feeCharged,
        record.resourceFee,
        record.instructions,
        record.diskReadBytes,
        record.writeBytes,
        record.resultMetaXdr,
        record.capturedAt,
        record.decodeError ?? null,
      );
  }

  async getTransaction(txHash: string): Promise<TransactionRecord | null> {
    const row = this.#db.prepare('SELECT * FROM transactions WHERE tx_hash = ?').get(txHash) as
      | TransactionRow
      | undefined;
    return row ? transactionOf(row) : null;
  }

  async saveStreamState(state: StreamState): Promise<void> {
    this.#ensureWritable('saveStreamState');
    this.#db
      .prepare(
        `INSERT INTO stream_state (key, cursor, ledger, updated_at, latest_ledger, latest_ledger_seen_at, failed_at, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET cursor = excluded.cursor,
                                        ledger = excluded.ledger,
                                        updated_at = excluded.updated_at,
                                        latest_ledger = excluded.latest_ledger,
                                        latest_ledger_seen_at = excluded.latest_ledger_seen_at,
                                        failed_at = excluded.failed_at,
                                        last_error = excluded.last_error`,
      )
      .run(
        state.key,
        state.cursor,
        state.ledger,
        state.updatedAt,
        state.latestLedger ?? null,
        state.latestLedgerSeenAt ?? null,
        state.failedAt ?? null,
        state.failedAt !== undefined ? state.lastError ?? null : null,
      );
  }

  async recordIngestGap(gap: IngestGapRecord): Promise<void> {
    this.#ensureWritable('recordIngestGap');
    this.#db
      .prepare(
        `INSERT INTO ingest_gaps (stream_key, contract_id, from_ledger, to_ledger, detected_at, backfilled)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(stream_key, from_ledger) DO UPDATE SET to_ledger = excluded.to_ledger,
                                                           backfilled = excluded.backfilled`,
      )
      .run(gap.streamKey, gap.contractId, gap.fromLedger, gap.toLedger, gap.detectedAt, gap.backfilled ? 1 : 0);
  }

  async listIngestGaps(): Promise<IngestGapRecord[]> {
    const rows = this.#db
      .prepare('SELECT * FROM ingest_gaps ORDER BY stream_key, from_ledger')
      .all() as unknown as IngestGapRow[];
    return rows.map((row) => ({
      streamKey: row.stream_key,
      contractId: row.contract_id,
      fromLedger: row.from_ledger,
      toLedger: row.to_ledger,
      detectedAt: row.detected_at,
      backfilled: row.backfilled === 1,
    }));
  }

  async loadStreamState(key: string): Promise<StreamState | null> {
    const row = this.#db.prepare('SELECT * FROM stream_state WHERE key = ?').get(key) as
      | StreamStateRow
      | undefined;
    return row ? streamStateOf(row) : null;
  }

  async listStreamStates(): Promise<StreamState[]> {
    const rows = this.#db
      .prepare('SELECT * FROM stream_state ORDER BY key')
      .all() as unknown as StreamStateRow[];
    return rows.map(streamStateOf);
  }

  async verifyCursors(): Promise<CursorCheck[]> {
    const states = await this.listStreamStates();
    const { maxLedger } = this.#db.prepare('SELECT MAX(ledger) AS maxLedger FROM events').get() as {
      maxLedger: number | null;
    };
    return states
      .filter((s) => s.cursor !== '')
      .map((s) => ({
        key: s.key,
        cursorLedger: s.ledger,
        maxStoredLedger: maxLedger,
        aheadOfStorage: maxLedger !== null ? s.ledger > maxLedger : s.ledger > 0,
      }));
  }

  /** Read-only. Serves the API's `/health`, so it must not take the write lock. */
  async healthCheck(): Promise<{ ok: boolean; detail: string }> {
    try {
      const { schemaVersion, eventCount } = await this.getStats();
      return {
        ok: schemaVersion === LATEST_SCHEMA_VERSION,
        detail:
          schemaVersion === LATEST_SCHEMA_VERSION
            ? `schema v${schemaVersion}, ${eventCount} event(s)`
            : `schema is v${schemaVersion}, expected v${LATEST_SCHEMA_VERSION} — run migrate()`,
      };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Writes, to prove the database is writable — a read-only mount or a full
   * disk only shows up on write. Preflight only; `lens doctor` calls this.
   *
   * The probe writes inside a transaction it always rolls back, so it takes the
   * write lock briefly but leaves no trace in the file and never runs DDL that
   * a concurrent reader could observe half-applied.
   */
  async writeProbe(): Promise<{ ok: boolean; detail: string }> {
    // Deliberately not #assertWritable: this method's whole job is to answer
    // "can this store be written to", and a read-only store is a legitimate
    // answer of no, not an error for the caller to handle.
    if (this.#readOnly) {
      return { ok: false, detail: `opened read-only, so writes are refused by configuration (${this.#path})` };
    }
    try {
      this.#db.exec('BEGIN IMMEDIATE');
      try {
        this.#db.exec('CREATE TABLE _lens_write_probe (id INTEGER PRIMARY KEY)');
        this.#db.exec('INSERT INTO _lens_write_probe (id) VALUES (1)');
      } finally {
        this.#db.exec('ROLLBACK');
      }
      const health = await this.healthCheck();
      return { ok: health.ok, detail: `writable, ${health.detail}` };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  async deleteEvents(ids: string[]): Promise<number> {
    this.#ensureWritable('deleteEvents');
    if (ids.length === 0) return 0;
    let removed = 0;
    this.#db.exec('BEGIN');
    try {
      const affected = new Set<string>();
      // Chunked under SQLite's bound-parameter limit. event_addresses goes by
      // ON DELETE CASCADE and events_fts by its delete trigger, as for prune.
      for (let i = 0; i < ids.length; i += DELETE_CHUNK) {
        const chunk = ids.slice(i, i + DELETE_CHUNK);
        const contracts = this.#db
          .prepare(`SELECT DISTINCT contract_id FROM events WHERE id IN (${chunk.map(() => '?').join(',')})`)
          .all(...chunk) as { contract_id: string }[];
        for (const row of contracts) affected.add(row.contract_id);
        const result = this.#db
          .prepare(`DELETE FROM events WHERE id IN (${chunk.map(() => '?').join(',')})`)
          .run(...chunk);
        removed += Number(result.changes);
      }
      this.#refreshContractSummaries([...affected]);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
    this.#countCache.clear();
    return removed;
  }

  async saveTransactionSources(sources: TransactionSource[]): Promise<number> {
    this.#ensureWritable('saveTransactionSources');
    assertTransactionSources(sources);
    if (sources.length === 0) return 0;
    const insert = this.#db.prepare(
      'INSERT OR IGNORE INTO transaction_sources (tx_hash, source_account, ledger) VALUES (?, ?, ?)',
    );
    let added = 0;
    this.#db.exec('BEGIN');
    try {
      for (const s of sources) added += Number(insert.run(s.txHash, s.sourceAccount, s.ledger).changes);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
    return added;
  }

  async getTransactionSources(txHashes: string[]): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    const unique = [...new Set(txHashes)];
    // Bound the placeholder count per statement.
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500);
      const rows = this.#db
        .prepare(
          `SELECT tx_hash, source_account FROM transaction_sources WHERE tx_hash IN (${chunk.map(() => '?').join(', ')})`,
        )
        .all(...chunk) as { tx_hash: string; source_account: string }[];
      for (const row of rows) found.set(row.tx_hash, row.source_account);
    }
    return found;
  }

  async pruneBefore(ledger: number): Promise<number> {
    this.#ensureWritable('pruneBefore');
    return this.prune({ beforeLedger: ledger });
  }

  async prune(filter: PruneFilter, options: PruneOptions = {}): Promise<number> {
    this.#ensureWritable('prune');
    const where = pruneWhere(resolvePruneFilter(filter, this.#now()));

    // A separate count-then-delete rather than reading `changes` off the
    // DELETE: `changes` after a DELETE is exact too, but a second statement
    // that only counts what will go lets us log or reject a huge prune before
    // it happens if we ever want to; today it just returns the number.
    const before = (
      this.#db.prepare(`SELECT COUNT(*) AS n FROM events ${where.clause}`).get(...where.values) as {
        n: number;
      }
    ).n;
    if (before === 0) return 0;

    // One transaction, which is what keeps the side tables honest: the
    // event_addresses and event_topics rows go with their events through
    // ON DELETE CASCADE, and events_fts through trg_events_fts_delete. Nothing
    // here deletes from them by hand, so there is no second code path to
    // forget when a fourth side table arrives -- but there is also nothing in
    // this method proving it, hence the orphan assertions in the tests.
    this.#db.exec('BEGIN');
    let removed = 0;
    try {
      const affected = (
        this.#db.prepare(`SELECT DISTINCT contract_id FROM events ${where.clause}`).all(...where.values) as {
          contract_id: string;
        }[]
      ).map((row) => row.contract_id);
      removed = Number(this.#db.prepare(`DELETE FROM events ${where.clause}`).run(...where.values).changes);
      this.#refreshContractSummaries(affected);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }

    // Those rows are gone, but a cached COUNT(*) would still report them.
    this.#countCache.clear();

    // VACUUM cannot run inside a transaction and reclaims the space the
    // deleted rows held -- without it the file never shrinks, which defeats
    // the entire point of pruning for disk usage. It takes an exclusive lock
    // and rewrites the whole file, so it is deliberately synchronous with the
    // delete rather than deferred: a caller running `lens prune` wants the
    // file smaller when the command returns, not eventually.
    //
    // In WAL mode VACUUM writes its result through the WAL rather than
    // truncating the main file directly -- the file on disk does not actually
    // shrink until a checkpoint flushes and truncates that WAL, so both run
    // together here.
    this.#perContractCache = undefined;
    if (removed > 0 && options.vacuum !== false && this.#path !== ':memory:') {
      this.#db.exec('VACUUM');
      this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }

    return removed;
  }

  async pruneToSize(targetBytes: number, chunkLedgers = 1000): Promise<PruneToSizeResult> {
    this.#ensureWritable('pruneToSize');
    const CHUNK_LEDGERS = Math.max(1, chunkLedgers);
    let ledgers = 0;
    let events = 0;
    let highestPrunedLedger: number | null = null;
    const total = (): number => {
      const { sizeBytes, walSizeBytes } = this.#sizes();
      return (sizeBytes ?? 0) + (walSizeBytes ?? 0);
    };
    if (this.#path === ':memory:') {
      return { rowsRemoved: 0, ledgersRemoved: 0, highestPrunedLedger: null, sizeBytesAfter: 0, withinTarget: true };
    }

    for (;;) {
      if (total() <= targetBytes) break;

      // The oldest ledger still present, and the ledger CHUNK_LEDGERS past it
      // — everything strictly below `cutoff` is one chunk's worth of the
      // oldest data. Using ledger boundaries rather than row LIMIT keeps a
      // ledger atomic: a half-pruned ledger would leave a gap in the middle
      // of the history, which is worse than a slightly larger prune.
      const oldest = this.#db.prepare('SELECT MIN(ledger) AS ledger FROM events').get() as {
        ledger: number | null;
      };
      if (oldest.ledger === null) break; // nothing left to prune
      const cutoff = oldest.ledger + CHUNK_LEDGERS;

      const removed = this.#db
        .prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT ledger) AS l, MAX(ledger) AS top FROM events WHERE ledger < ?')
        .get(cutoff) as { n: number; l: number; top: number | null };
      if (removed.n === 0) break; // fewer than a chunk's worth left; nothing more to give

      this.#db.exec('BEGIN');
      try {
        const affected = (
          this.#db.prepare('SELECT DISTINCT contract_id FROM events WHERE ledger < ?').all(cutoff) as {
            contract_id: string;
          }[]
        ).map((row) => row.contract_id);
        this.#db.prepare('DELETE FROM events WHERE ledger < ?').run(cutoff);
        this.#refreshContractSummaries(affected);
        this.#db.exec('COMMIT');
      } catch (error) {
        this.#db.exec('ROLLBACK');
        throw error;
      }
      ledgers += removed.l;
      events += removed.n;
      highestPrunedLedger = removed.top;
    }

    if (events > 0) {
      this.#db.exec('VACUUM');
      this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      this.#log.info(
        'prune_by_size',
        `pruned ${events} event(s) across ${ledgers} ledger(s) to fit under ${targetBytes} bytes`,
        { events, ledgers, targetBytes },
      );
    }

    const sizeBytesAfter = total();
    return {
      rowsRemoved: events,
      ledgersRemoved: ledgers,
      highestPrunedLedger,
      sizeBytesAfter,
      withinTarget: sizeBytesAfter <= targetBytes,
    };
  }

  async redecode(all = false): Promise<number> {
    this.#ensureWritable('redecode');
    const rows = this.#rawRows(all ? '' : 'WHERE decode_error IS NOT NULL');
    if (rows.length === 0) return 0;

    const update = this.#recomputeStatement();
    this.#db.exec('BEGIN');
    try {
      for (const row of rows) {
        const { params, event } = this.#recompute(row);
        update.run(...params);
        this.#refreshAddresses(row.id, event);
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }

    return rows.length;
  }

  /**
   * Replace `topics_json`/`value_json` with `COLD_MARKER` for every row whose
   * `ledger_closed_at` is older than `olderThanDays` (#413/#188). The raw XDR
   * columns are untouched, so the event is fully recoverable — `rowToEvent`
   * re-decodes it on read, through `#coldCache` — this only stops paying to
   * store a decoded copy of rows that are rarely read.
   * @returns the number of rows marked cold.
   */
  async dropDecodedBefore(olderThanDays: number): Promise<number> {
    this.#ensureWritable('dropDecodedBefore');
    const cutoffUnix = this.#now() / 1000 - olderThanDays * 86400;
    const result = this.#db
      .prepare(
        `UPDATE events SET topics_json = ?, value_json = ?
         WHERE closed_at_unix < ? AND topics_json != ? AND value_json != ?`,
      )
      .run(COLD_MARKER_JSON, COLD_MARKER_JSON, cutoffUnix, COLD_MARKER_JSON, COLD_MARKER_JSON);
    return Number(result.changes);
  }

  async checkIntegrity(): Promise<IntegrityProblem[]> {
    const rows = this.#db
      .prepare(
        `SELECT id, topics_json, topics_xdr_json, value_json, topic_count,
                topic0, topic1, topic2, topic3
         FROM events`,
      )
      .all() as {
      id: string;
      topics_json: string;
      topics_xdr_json: string | Uint8Array;
      value_json: string;
      topic_count: number;
      topic0: string | null;
      topic1: string | null;
      topic2: string | null;
      topic3: string | null;
    }[];

    const results: IntegrityProblem[] = [];
    for (const row of rows) {
      // A cold row (#413/#188) deliberately holds the marker instead of a
      // decoded shape; checking it against topic0..3 would just flag the
      // intentional gap as corruption.
      if (row.topics_json === COLD_MARKER_JSON || row.value_json === COLD_MARKER_JSON) continue;
      const problems: string[] = [];

      let topics: DecodedValue[] | undefined;
      try {
        topics = JSON.parse(row.topics_json) as DecodedValue[];
        if (!Array.isArray(topics)) problems.push('topics_json is not a JSON array');
      } catch {
        problems.push('topics_json is not valid JSON');
      }
      try {
        JSON.parse(decompressXdrColumn(row.topics_xdr_json));
      } catch {
        problems.push('topics_xdr_json is not valid JSON (or not validly compressed)');
      }
      try {
        JSON.parse(row.value_json);
      } catch {
        problems.push('value_json is not valid JSON');
      }

      if (topics && Array.isArray(topics)) {
        if (topics.length !== row.topic_count) {
          problems.push(`topic_count (${row.topic_count}) does not match topics_json length (${topics.length})`);
        }
        const expected = [topicKey(topics[0]), topicKey(topics[1]), topicKey(topics[2]), topicKey(topics[3])];
        const actual = [row.topic0, row.topic1, row.topic2, row.topic3];
        expected.forEach((exp, i) => {
          if (exp !== actual[i]) {
            problems.push(`topic${i} is "${actual[i]}", expected "${exp}" from topics_json`);
          }
        });
      }

      if (problems.length > 0) results.push({ kind: 'event', id: row.id, problems });
    }
    results.push(...this.#contractSummaryProblems());
    results.push(...this.#batchProblems());
    return results;
  }

  /**
   * #395: recompute each batch's checksum over the raw XDR now stored. A batch
   * with rows that have since been pruned is skipped, since the checksum covers
   * the batch as a whole and a legitimate prune is not corruption.
   */
  #batchProblems(): IntegrityProblem[] {
    const batches = this.#db
      .prepare('SELECT id, event_ids_json, checksum FROM insert_batches ORDER BY id')
      .all() as { id: number; event_ids_json: string; checksum: string }[];
    const problems: IntegrityProblem[] = [];
    for (const batch of batches) {
      let ids: string[];
      try {
        ids = JSON.parse(batch.event_ids_json) as string[];
      } catch {
        problems.push({ kind: 'batch', id: String(batch.id), problems: ['event_ids_json is not valid JSON'] });
        continue;
      }
      const rows: EventRow[] = [];
      for (let i = 0; i < ids.length; i += DELETE_CHUNK) {
        const chunk = ids.slice(i, i + DELETE_CHUNK);
        rows.push(
          ...(this.#db
            .prepare(`SELECT * FROM events WHERE id IN (${chunk.map(() => '?').join(', ')})`)
            .all(...chunk) as unknown as EventRow[]),
        );
      }
      if (rows.length < ids.length) continue;
      let actual: string;
      try {
        // Raw XDR only: a broken decoded column is an event problem, not a checksum one.
        actual = batchChecksum(
          rows.map((row) => ({
            id: row.id,
            topicsXdr: JSON.parse(decompressXdrColumn(row.topics_xdr_json)) as string[],
            valueXdr: decompressXdrColumn(row.value_xdr),
          })),
        );
      } catch {
        actual = 'unreadable';
      }
      if (actual !== batch.checksum) {
        problems.push({
          kind: 'batch',
          id: String(batch.id),
          problems: [
            `checksum mismatch over the raw XDR of ${ids.length} event(s) (${ids[0]} .. ${ids.at(-1)}): ` +
              `stored ${batch.checksum.slice(0, 12)}, recomputed ${actual.slice(0, 12)}`,
          ],
        });
      }
    }
    return problems;
  }

  #contractSummaryProblems(): { kind: 'contract_summary'; id: string; problems: string[] }[] {
    const actual = this.#db
      .prepare(
        `SELECT contract_id, COUNT(*) AS event_count, MIN(ledger) AS first_ledger,
                MAX(ledger) AS last_ledger, MAX(ledger_closed_at) AS last_seen_at
         FROM events
         GROUP BY contract_id`,
      )
      .all() as {
      contract_id: string;
      event_count: number;
      first_ledger: number;
      last_ledger: number;
      last_seen_at: string;
    }[];
    const summaries = this.#db
      .prepare('SELECT contract_id, event_count, first_ledger, last_ledger, last_seen_at FROM contract_summaries')
      .all() as {
      contract_id: string;
      event_count: number;
      first_ledger: number;
      last_ledger: number;
      last_seen_at: string;
    }[];
    const actualById = new Map(actual.map((row) => [row.contract_id, row]));
    const storedById = new Map(summaries.map((row) => [row.contract_id, row]));
    const ids = new Set([...actualById.keys(), ...storedById.keys()]);
    const problems: { kind: 'contract_summary'; id: string; problems: string[] }[] = [];
    for (const id of ids) {
      const expected = actualById.get(id);
      const stored = storedById.get(id);
      if (
        !expected ||
        !stored ||
        expected.event_count !== stored.event_count ||
        expected.first_ledger !== stored.first_ledger ||
        expected.last_ledger !== stored.last_ledger ||
        expected.last_seen_at !== stored.last_seen_at
      ) {
        problems.push({
          kind: 'contract_summary',
          id,
          problems: [
            `contract summary is ${stored ? JSON.stringify(stored) : 'missing'}, expected ${
              expected ? JSON.stringify(expected) : 'no events'
            }`,
          ],
        });
      }
    }
    return problems;
  }

  async repairRow(id: string): Promise<void> {
    this.#ensureWritable('repairRow');
    const rows = this.#rawRows('WHERE id = ?', [id]);
    if (rows.length === 0) return;
    const { params, event } = this.#recompute(rows[0]!);
    this.#db.exec('BEGIN');
    try {
      this.#recomputeStatement().run(...params);
      this.#refreshAddresses(id, event);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  async repairContractSummary(contractId: string): Promise<void> {
    this.#db.exec('BEGIN');
    try {
      this.#refreshContractSummaries([contractId]);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  async repairAllContractSummaries(): Promise<string[]> {
    const problems = this.#contractSummaryProblems();
    const ids = problems.map((p) => p.id);
    if (ids.length === 0) return [];
    this.#db.exec('BEGIN');
    try {
      this.#refreshContractSummaries(ids);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
    return ids;
  }

  #refreshContractSummaries(contractIds: string[]): void {
    if (contractIds.length === 0) return;
    const remove = this.#db.prepare('DELETE FROM contract_summaries WHERE contract_id = ?');
    const refresh = this.#db.prepare(
      `INSERT INTO contract_summaries (contract_id, event_count, first_ledger, last_ledger, last_seen_at)
       SELECT contract_id, COUNT(*), MIN(ledger), MAX(ledger), MAX(ledger_closed_at)
         FROM events
        WHERE contract_id = ?
        GROUP BY contract_id`,
    );
    for (const contractId of contractIds) {
      remove.run(contractId);
      refresh.run(contractId);
    }
  }

  /** Replace one event's address-index rows with a fresh extraction. */
  #refreshAddresses(eventId: string, event: LensEvent): void {
    this.#db.prepare('DELETE FROM event_addresses WHERE event_id = ?').run(eventId);
    this.#db.prepare('DELETE FROM event_topics WHERE event_id = ?').run(eventId);
    this.#insertAddresses(eventId, event);
  }

  /** Shared shape read by both redecode() and repairRow() to recompute derived columns. */
  #rawRows(whereClause: string, params: SqlParam[] = []): RawRow[] {
    return this.#db
      .prepare(
        `SELECT id, contract_id, type, ledger, ledger_closed_at, tx_hash,
                transaction_index, operation_index, in_successful_call,
                topics_xdr_json, value_xdr, indexed_at
         FROM events
         ${whereClause}`,
      )
      .all(...params) as unknown as RawRow[];
  }

  #recomputeStatement(): StatementSync {
    return this.#db.prepare(`
      UPDATE events SET
        topics_json = ?, topics_xdr_json = ?, topic_count = ?,
        topic0 = ?, topic1 = ?, topic2 = ?, topic3 = ?,
        topic0_type = ?, topic1_type = ?, topic2_type = ?, topic3_type = ?,
        value_type = ?, value_json = ?, value_xdr = ?, decode_error = ?
      WHERE id = ?
    `);
  }

  #recompute(row: RawRow): { params: SqlParam[]; event: LensEvent } {
    const raw: RawEventInput = {
      id: row.id,
      contractId: row.contract_id,
      type: row.type,
      ledger: row.ledger,
      ledgerClosedAt: row.ledger_closed_at,
      txHash: row.tx_hash,
      transactionIndex: row.transaction_index,
      operationIndex: row.operation_index,
      inSuccessfulContractCall: row.in_successful_call === 1,
      topic: JSON.parse(decompressXdrColumn(row.topics_xdr_json)) as string[],
      value: decompressXdrColumn(row.value_xdr),
    };
    // Re-decode with the current decoder, from the raw XDR every row keeps for
    // exactly this — indexedAt is left untouched, since it records when the
    // event was first ingested, not when it was decoded or repaired.
    const redecoded = decodeEvent(raw, new Date(row.indexed_at));
    const params: SqlParam[] = [
      JSON.stringify(redecoded.topics),
      // A row rewritten by redecode()/repairRow() is written back compressed
      // regardless of what format it was in before, so both quietly upgrade
      // any pre-#35 row they happen to touch to the smaller format.
      encodeXdrColumn(JSON.stringify(redecoded.topicsXdr)),
      redecoded.topics.length,
      topicKey(redecoded.topics[0]),
      topicKey(redecoded.topics[1]),
      topicKey(redecoded.topics[2]),
      topicKey(redecoded.topics[3]),
      topicType(redecoded.topics[0]),
      topicType(redecoded.topics[1]),
      topicType(redecoded.topics[2]),
      topicType(redecoded.topics[3]),
      redecoded.value.type,
      JSON.stringify(redecoded.value),
      encodeXdrColumn(redecoded.valueXdr),
      redecoded.decodeError ?? null,
      row.id,
    ];
    return { params, event: redecoded };
  }

  async rebuildSearchIndex(): Promise<void> {
    this.#ensureWritable('rebuildSearchIndex');
    if (!this.#searchAvailable) {
      throw new Error('rebuildSearchIndex requires the FTS5 SQLite extension, which this build does not have.');
    }
    this.#db.exec('BEGIN');
    try {
      this.#db.exec('DELETE FROM events_fts');
      this.#db.exec(`
        INSERT INTO events_fts (event_id, topics_text, value_text)
        SELECT id, topics_json, value_json FROM events
      `);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Write a complete, consistent copy of the database to `destPath` (#91):
   * events, stream cursors, contract specs and schema, so restoring it resumes
   * indexing exactly where the backup was taken. Safe while the indexer runs —
   * `VACUUM INTO` reads one snapshot — and refuses to overwrite an existing file.
   */
  async backupTo(destPath: string): Promise<void> {
    // Writes only destPath; see exportSnapshot for why read-only is fine here.
    if (this.#path === ':memory:') throw new Error('an in-memory database has nothing on disk to back up');
    if (existsSync(destPath)) throw new Error(`${destPath} already exists; refusing to overwrite it`);
    this.#db.prepare('VACUUM INTO ?').run(destPath);
  }

  async exportSnapshot(destPath: string, filter?: EventQuery): Promise<number> {
    // VACUUM INTO takes a consistent, point-in-time copy even while another
    // connection (the indexer) is mid-write — it is SQLite's own supported
    // mechanism for exactly this, which is why the issue names it directly.
    // Copying the live file instead risks capturing a torn WAL checkpoint.
    //
    // The temp path is always built with join(tmpdir(), ...): a path derived
    // from the database path with a hard-coded separator breaks on Windows,
    // and a temp file next to the database can be locked by the same process.
    const tempPath = join(tmpdir(), `lens-snapshot-${randomUUID()}.db`);
    this.#db.prepare('VACUUM INTO ?').run(tempPath);

    const snapshot = new DatabaseSync(tempPath);
    try {
      // Read every row into memory and close the statement before touching the
      // output file: on Windows an open statement keeps the temp database's
      // file handle alive, and rm() then fails with EBUSY.
      // #155: a subset export reuses the queryEvents WHERE builder verbatim —
      // the snapshot has the same schema, so a filter means exactly the same
      // thing here as it does on a live query.
      const { clause, values } = filter ? buildWhere({ ...filter, includeHidden: true }) : { clause: '', values: [] as SqlParam[] };
      const rows = snapshot
        .prepare(`SELECT * FROM events ${clause} ORDER BY id ASC`)
        .all(...values) as unknown as EventRow[];
      const out = createWriteStream(destPath, { encoding: 'utf8' });
      try {
        for (const row of rows) out.write(`${JSON.stringify(rowToEvent(row, this.#coldCache))}
`);
      } finally {
        await new Promise<void>((resolve, reject) => {
          out.end((error: unknown) => (error ? reject(error) : resolve()));
        });
      }
      return rows.length;
    } finally {
      snapshot.close();
      // Retry the unlink: Windows can hold the handle a moment past close().
      await rmWithRetry(tempPath);
    }
  }

  async importSnapshot(srcPath: string): Promise<number> {
    this.#ensureWritable('importSnapshot');
    this.#ensureQuarantineTable();
    const lines = createInterface({ input: createReadStream(srcPath, { encoding: 'utf8' }) });
    const BATCH_SIZE = 500;
    let batch: LensEvent[] = [];
    let inserted = 0;
    let lineNumber = 0;

    const flush = async (): Promise<void> => {
      if (batch.length === 0) return;
      inserted += await this.insertDecoded(batch);
      batch = [];
    };

    for await (const line of lines) {
      lineNumber++;
      const trimmed = line.trim();
      if (trimmed === '') continue; // NDJSON: a blank line is not a record
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        throw new Error(
          `invalid NDJSON at ${srcPath}:${lineNumber}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`invalid NDJSON at ${srcPath}:${lineNumber}: expected a JSON object event`);
      }
      batch.push(parsed as LensEvent);
      if (batch.length >= BATCH_SIZE) await flush();
    }
    await flush();

    return inserted;
  }

  /**
   * Whether this SQLite build has FTS5 compiled in. Checked once at
   * construction via PRAGMA compile_options — cheap, and the answer cannot
   * change for the lifetime of a process, so there is nothing to gain by
   * re-checking per call.
   */
  #hasFts5(): boolean {
    try {
      const options = this.#db.prepare('PRAGMA compile_options').all() as { compile_options: string }[];
      return options.some((row) => row.compile_options === 'ENABLE_FTS5');
    } catch {
      return false;
    }
  }

  async checkpoint(mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'TRUNCATE'): Promise<void> {
    this.#ensureWritable('checkpoint');
    if (this.#path === ':memory:') return; // no WAL file to checkpoint
    // The mode is typed and only ever one of four literal SQL keywords, never
    // interpolated from anything a caller could inject.
    this.#db.exec(`PRAGMA wal_checkpoint(${mode})`);
  }

  /** The configured disk target, if any. The indexer reads this to decide
   * whether to schedule pruneToSize() on an interval. */
  get sizeTargetBytes(): number | undefined {
    return this.#sizeTargetBytes;
  }

  streamEvents(query?: EventQuery): AsyncIterable<LensEvent> {
    return streamEventsViaPaging((q) => this.queryEvents(q), query);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#checkpointTimer) {
      clearInterval(this.#checkpointTimer);
      this.#checkpointTimer = undefined;
    }
    // Drop cached statements before closing the connection: on Windows an
    // outstanding statement keeps the database file handle open, so a test
    // that closes the store and then deletes its temp directory fails with
    // EBUSY unless everything is released first.
    this.#statements = null;
    this.#countCache.clear();
    this.#db.close();
  }
}

// ---------------------------------------------------------------------------
// row mapping
// ---------------------------------------------------------------------------

interface RawRow {
  id: string;
  contract_id: string;
  type: 'contract' | 'system';
  ledger: number;
  ledger_closed_at: string;
  tx_hash: string;
  transaction_index: number;
  operation_index: number;
  in_successful_call: number;
  topics_xdr_json: string | Uint8Array;
  value_xdr: string | Uint8Array;
  indexed_at: string;
}

interface EventRow {
  id: string;
  contract_id: string;
  type: 'contract' | 'system';
  ledger: number;
  ledger_closed_at: string;
  closed_at_unix: number;
  tx_hash: string;
  transaction_index: number;
  operation_index: number;
  in_successful_call: number;
  topics_json: string;
  topics_xdr_json: string | Uint8Array;
  topic_count: number;
  topic0: string | null;
  topic1: string | null;
  topic2: string | null;
  topic3: string | null;
  value_type: string;
  value_json: string;
  value_xdr: string | Uint8Array;
  decode_error: string | null;
  indexed_at: string;
  written_by_version: string | null;
}

interface Statements {
  insert: StatementSync;
  byId: StatementSync;
  insertAddress: StatementSync;
  insertDeepTopic: StatementSync;
  insertTypedField: StatementSync;
}

function buildStatements(db: DatabaseSync): Statements {
  return {
    // INSERT OR IGNORE gives idempotency on the event id, which is what makes
    // Module 1's at-least-once delivery safe to replay.
    insert: db.prepare(`
      INSERT OR IGNORE INTO events (
        id, contract_id, type, ledger, ledger_closed_at, closed_at_unix,
        tx_hash, transaction_index, operation_index, in_successful_call,
        topics_json, topics_xdr_json, topic_count, topic0, topic1, topic2, topic3,
        topic0_type, topic1_type, topic2_type, topic3_type,
        value_type, value_json, value_xdr, decode_error, indexed_at, written_by_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    byId: db.prepare('SELECT * FROM events WHERE id = ?'),
    insertAddress: db.prepare(`
      INSERT INTO event_addresses (event_id, address, position, muxed_id)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (event_id, address, position) DO UPDATE SET muxed_id = excluded.muxed_id
      WHERE excluded.muxed_id IS NOT NULL AND event_addresses.muxed_id IS NOT excluded.muxed_id
    `),
    insertDeepTopic: db.prepare(
      'INSERT OR IGNORE INTO event_topics (event_id, position, topic, type) VALUES (?, ?, ?, ?)',
    ),
    insertTypedField: db.prepare(
      'INSERT OR IGNORE INTO typed_event_fields (event_id, field_name, field_type, text_value, numeric_value, decimal_value) VALUES (?, ?, ?, ?, ?, ?)',
    ),
  };
}

type SqlParam = string | number | bigint | null | Buffer;

function insertParams(e: LensEvent): SqlParam[] {
  const closedAtUnix = Math.floor(new Date(e.ledgerClosedAt).getTime() / 1000);
  return [
    e.id,
    e.contractId,
    e.type,
    e.ledger,
    e.ledgerClosedAt,
    Number.isFinite(closedAtUnix) ? closedAtUnix : 0,
    e.txHash,
    e.transactionIndex,
    e.operationIndex,
    e.inSuccessfulContractCall ? 1 : 0,
    JSON.stringify(e.topics),
    encodeXdrColumn(JSON.stringify(e.topicsXdr)),
    e.topics.length,
    topicKey(e.topics[0]),
    topicKey(e.topics[1]),
    topicKey(e.topics[2]),
    topicKey(e.topics[3]),
    topicType(e.topics[0]),
    topicType(e.topics[1]),
    topicType(e.topics[2]),
    topicType(e.topics[3]),
    e.value.type,
    JSON.stringify(e.value),
    encodeXdrColumn(e.valueXdr),
    e.decodeError ?? null,
    e.indexedAt,
    LENS_VERSION,
  ];
}

/** JSON-encoded form of `COLD_MARKER`, as stored in the TEXT columns. */
const COLD_MARKER_JSON = JSON.stringify(COLD_MARKER);

/**
 * Tiny read-through cache for cold rows' re-decoded form, keyed by event id.
 * Bounded so a `queryEvents` scan over a long cold range cannot grow this
 * without limit; a plain Map eviction (delete+re-set oldest) is enough since
 * this is a convenience cache, not a correctness-bearing one.
 */
class ColdDecodeCache {
  readonly #max: number;
  readonly #map = new Map<string, { topics: DecodedValue[]; value: DecodedValue }>();
  constructor(max = 500) {
    this.#max = max;
  }
  get(id: string): { topics: DecodedValue[]; value: DecodedValue } | undefined {
    return this.#map.get(id);
  }
  set(id: string, entry: { topics: DecodedValue[]; value: DecodedValue }): void {
    if (this.#map.size >= this.#max) {
      const oldest = this.#map.keys().next().value;
      if (oldest !== undefined) this.#map.delete(oldest);
    }
    this.#map.set(id, entry);
  }
}

function rowToEvent(row: EventRow, coldCache?: ColdDecodeCache): LensEvent {
  const topicsXdr = JSON.parse(decompressXdrColumn(row.topics_xdr_json)) as string[];
  const valueXdr = decompressXdrColumn(row.value_xdr);
  let topics: DecodedValue[];
  let value: DecodedValue;
  if (row.topics_json === COLD_MARKER_JSON || row.value_json === COLD_MARKER_JSON) {
    const cached = coldCache?.get(row.id);
    if (cached) {
      ({ topics, value } = cached);
    } else {
      topics = topicsXdr.map((t) => decodeScVal(t));
      value = decodeScVal(valueXdr);
      coldCache?.set(row.id, { topics, value });
    }
  } else {
    topics = JSON.parse(row.topics_json) as DecodedValue[];
    value = JSON.parse(row.value_json) as DecodedValue;
  }
  return {
    id: row.id,
    contractId: row.contract_id,
    type: row.type,
    ledger: row.ledger,
    ledgerClosedAt: row.ledger_closed_at,
    txHash: row.tx_hash,
    transactionIndex: row.transaction_index,
    operationIndex: row.operation_index,
    inSuccessfulContractCall: row.in_successful_call === 1,
    topics,
    topicsXdr,
    value,
    valueXdr,
    decodeError: row.decode_error ?? undefined,
    indexedAt: row.indexed_at,
    writtenByVersion: row.written_by_version ?? undefined,
  };
}

const BUCKET_SECONDS: Record<TimeBucket, number> = { minute: 60, hour: 3600, day: 86400 };

/** Build the WHERE clause for a query. All conditions are ANDed. */
function buildWhere(query: EventQuery): { clause: string; values: SqlParam[] } {
  const conditions: string[] = [];
  const values: SqlParam[] = [];
  validateTypedFieldQuery(query);

  if (query.topicsJsonPath !== undefined) {
    // SQLite's json_extract takes a path to one value, not a predicate
    // language (#410): there is no SQLite equivalent of Postgres'
    // jsonb_path_exists over a jsonpath with its own `?` filter expressions.
    // Rejected outright rather than silently ignored, so a query written
    // against Postgres fails loudly here instead of quietly matching too much.
    throw new RangeError('topicsJsonPath is only supported on PostgresEventStore');
  }

  // contractId and contractIds are the same restriction written two ways —
  // honouring both would AND them, which silently means "the overlap only".
  if (query.contractId !== undefined && query.contractIds !== undefined) {
    throw new RangeError('query sets both contractId and contractIds; use one or the other');
  }
  if (query.contractIds !== undefined && query.contractIds.length > MAX_QUERY_CONTRACT_IDS) {
    throw new RangeError(
      `contractIds is capped at ${MAX_QUERY_CONTRACT_IDS} ids, got ${query.contractIds.length}`,
    );
  }
  if (query.contractId) {
    conditions.push('contract_id = ?');
    values.push(query.contractId);
  }
  if (query.contractIds !== undefined) {
    if (query.contractIds.length === 0) {
      // An explicitly empty list is the empty set: it must match nothing, not
      // become "no filter" and match everything.
      conditions.push('0 = 1');
    } else {
      conditions.push(`contract_id IN (${query.contractIds.map(() => '?').join(', ')})`);
      values.push(...query.contractIds);
    }
  }
  // #389: hidden contracts drop out of every query that does not name them.
  if (query.contractId === undefined && query.contractIds === undefined && query.includeHidden !== true) {
    conditions.push('contract_id NOT IN (SELECT contract_id FROM hidden_contracts)');
  }
  if (query.type !== undefined) {
    conditions.push('type = ?');
    values.push(query.type);
  }
  if (query.txHash) {
    conditions.push('tx_hash = ?');
    values.push(query.txHash);
  }
  if (query.search) {
    // A quoted phrase, not the raw string, so a user's own FTS5 operator
    // characters (AND, OR, NOT, *, -) are matched literally rather than
    // parsed as query syntax — a search for "high-value" must not become a
    // "high NOT value" query because it contains a hyphen.
    conditions.push('id IN (SELECT event_id FROM events_fts WHERE events_fts MATCH ?)');
    values.push(ftsPhraseQuery(query.search));
  }
  if (query.address) {
    const muxedAddress = parseMuxedAddress(query.address);
    if (muxedAddress) {
      const position = query.addressPosition !== undefined ? ' AND position = ?' : '';
      conditions.push(
        `id IN (SELECT event_id FROM event_addresses WHERE address = ? AND muxed_id = ?${position})`,
      );
      values.push(muxedAddress.baseAddress, muxedAddress.muxedId);
      if (query.addressPosition !== undefined) values.push(query.addressPosition);
    } else {
      // IN (subquery), not a JOIN or a correlated EXISTS: a JOIN would multiply
      // the row when an address appears at several positions in one event,
      // before the pagination LIMIT ever sees it. A correlated EXISTS measured
      // slower in practice — SQLite drove it from a full scan of events,
      // checking event_addresses per row, rather than from the address index —
      // confirmed with EXPLAIN QUERY PLAN before choosing this form over it.
      // IN (SELECT ...) drives from idx_event_addresses_address instead: find
      // the matching event_ids first, then look each up by primary key.
      if (query.addressPosition !== undefined) {
        // Narrowing the same subquery (#147). The address index includes
        // position through the WITHOUT ROWID primary key.
        conditions.push('id IN (SELECT event_id FROM event_addresses WHERE address = ? AND position = ?)');
        values.push(query.address, query.addressPosition);
      } else {
        conditions.push('id IN (SELECT event_id FROM event_addresses WHERE address = ?)');
        values.push(query.address);
      }
    }
  }
  // Compared against undefined, not truthiness: index 0 is the first
  // transaction in a ledger and the first operation in a transaction, so it is
  // the single most likely value anyone filters on.
  if (query.transactionIndex !== undefined) {
    conditions.push('transaction_index = ?');
    values.push(query.transactionIndex);
  }
  if (query.operationIndex !== undefined) {
    conditions.push('operation_index = ?');
    values.push(query.operationIndex);
  }
  if (query.fromLedger !== undefined) {
    conditions.push('ledger >= ?');
    values.push(query.fromLedger);
  }
  if (query.toLedger !== undefined) {
    conditions.push('ledger <= ?');
    values.push(query.toLedger);
  }
  // Seconds since the epoch against the indexed integer column, rather than
  // lexicographic comparison on the ISO text — the column exists for this.
  if (query.fromTime !== undefined) {
    conditions.push('closed_at_unix >= ?');
    values.push(query.fromTime);
  }
  if (query.toTime !== undefined) {
    conditions.push('closed_at_unix <= ?');
    values.push(query.toTime);
  }
  if (query.indexedAfter !== undefined) {
    conditions.push('indexed_at > ?');
    values.push(query.indexedAfter);
  }
  if (query.successfulOnly === true) {
    conditions.push('in_successful_call = 1');
  }
  if (query.typedField !== undefined) {
    const parts = ['field_name = ?'];
    values.push(query.typedField);
    if (query.typedValue !== undefined) {
      parts.push('text_value = ?');
      values.push(query.typedValue);
    }
    for (const [operator, value] of [
      ['>', query.typedGt],
      ['>=', query.typedGte],
      ['<', query.typedLt],
      ['<=', query.typedLte],
    ] as const) {
      if (value !== undefined) {
        // #397: compared on the exact, sortable decimal text, so i128/u128
        // bounds work at full width (validated in validateTypedFieldQuery).
        parts.push(`decimal_value ${operator} ?`);
        values.push(encodeSortableDecimal(BigInt(value)));
      }
    }
    conditions.push(`id IN (SELECT event_id FROM typed_event_fields WHERE ${parts.join(' AND ')})`);
  }

  // Topic prefix match. `null` is a wildcard for that position; only the first
  // four positions are indexed, and positions beyond that are rejected by the
  // caller rather than silently ignored.
  //
  // `topicTypes` runs parallel to `topics` (#146): a non-null entry also
  // requires that position's ScVal type, so `symbol` transfer excludes the
  // string "transfer". An untyped position compares the value alone, exactly
  // as before.
  const depth = Math.max(query.topics?.length ?? 0, query.topicTypes?.length ?? 0);
  for (let i = 0; i < depth; i++) {
    const topic = query.topics?.[i] ?? null;
    const type = query.topicTypes?.[i] ?? null;
    if (topic === null && type === null) continue;
    const column = TOPIC_COLUMNS[i];
    if (!column) {
      // Position 4+: the event_topics side table (#164).
      const parts = ['position = ?'];
      values.push(i);
      if (topic !== null) {
        parts.push('topic = ?');
        values.push(topic);
      }
      if (type !== null) {
        parts.push('type = ?');
        values.push(type);
      }
      conditions.push(`id IN (SELECT event_id FROM event_topics WHERE ${parts.join(' AND ')})`);
      continue;
    }
    if (topic !== null) {
      conditions.push(`${column} = ?`);
      values.push(topic);
    }
    if (type !== null) {
      conditions.push(`${column}_type = ?`);
      values.push(type);
    }
  }

  return {
    clause: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
    values,
  };
}

/**
 * Turn arbitrary user input into a literal FTS5 phrase query: wrap in double
 * quotes, doubling any quote already inside (FTS5's own escaping rule for a
 * quote character within a quoted string).
 */
/**
 * The WHERE clause for a prune, built once and used by both the count and the
 * DELETE so they cannot disagree about what is about to go.
 *
 * Both columns it filters on are already indexed --
 * `idx_events_contract_id_desc` and `idx_events_closed_at_unix` -- so neither
 * shape is a full scan.
 */
function pruneWhere(filter: ResolvedPruneFilter): { clause: string; values: SqlParam[] } {
  const conditions: string[] = [];
  const values: SqlParam[] = [];
  if (filter.contractId !== undefined) {
    conditions.push('contract_id = ?');
    values.push(filter.contractId);
  }
  if (filter.beforeLedger !== undefined) {
    conditions.push('ledger < ?');
    values.push(filter.beforeLedger);
  }
  if (filter.beforeClosedAtUnix !== undefined) {
    conditions.push('closed_at_unix < ?');
    values.push(filter.beforeClosedAtUnix);
  }
  // resolvePruneFilter has already refused an empty filter.
  return { clause: `WHERE ${conditions.join(' AND ')}`, values };
}

function ftsPhraseQuery(text: string): string {
  return `"${text.replace(/"/g, '""')}"`;
}

/** Divide two BigInts as a decimal string, exact when it terminates, else 12 fractional digits. */
function divideDecimal(numerator: bigint, denominator: bigint): string {
  const negative = numerator < 0 !== denominator < 0;
  let n = numerator < 0 ? -numerator : numerator;
  const d = denominator < 0 ? -denominator : denominator;
  const q = n / d;
  let r = n % d;
  let digits = q.toString();
  if (r !== 0n) {
    digits += '.';
    const seen: string[] = [];
    for (let i = 0; i < 12 && r !== 0n; i++) {
      n = r * 10n;
      seen.push(String(n / d));
      r = n % d;
    }
    digits += seen.join('');
  }
  return (negative ? '-' : '') + digits;
}

/** Number of topic positions that can be filtered on. */
export const INDEXED_TOPIC_DEPTH = 4;

/** The indexed topic columns, in position order — the only valid `topicN` names. */
const TOPIC_COLUMNS = ['topic0', 'topic1', 'topic2', 'topic3'] as const;

/**
 * Size of one file, or null when it does not exist.
 *
 * A missing `-wal` is the normal state for a database that has checkpointed or
 * was never opened in WAL mode, so it is absence rather than an error.
 */
function fileSize(path: string): number | null {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}

/**
 * Remove a file, retrying briefly on Windows' transient EBUSY/EPERM.
 *
 * POSIX unlinks a file whose handle is still open; Windows refuses until the
 * last handle closes, and SQLite can take a moment past `close()` to release
 * its own. A few short retries turn that race into a non-event.
 */
async function rmWithRetry(path: string, attempts = 10): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await rm(path, { force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (i >= attempts || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOTEMPTY')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (i + 1)));
    }
  }
}

interface SpecRow {
  contract_id: string;
  source: ContractSpecRecord['source'];
  wasm_hash: string | null;
  entries_xdr: string;
  event_count: number;
  error: string | null;
  fetched_at: string;
}

function specSummary(row: Omit<SpecRow, 'entries_xdr'>): Omit<ContractSpecRecord, 'entriesXdr'> {
  return {
    contractId: row.contract_id,
    source: row.source,
    ...(row.wasm_hash !== null ? { wasmHash: row.wasm_hash } : {}),
    eventCount: row.event_count,
    ...(row.error !== null ? { error: row.error } : {}),
    fetchedAt: row.fetched_at,
  };
}

interface TransactionRow {
  tx_hash: string;
  ledger: number;
  fee_charged: string | null;
  resource_fee: string | null;
  instructions: number | null;
  disk_read_bytes: number | null;
  write_bytes: number | null;
  result_meta_xdr: string | null;
  captured_at: string;
  decode_error: string | null;
}

function transactionOf(row: TransactionRow): TransactionRecord {
  return {
    txHash: row.tx_hash,
    ledger: row.ledger,
    feeCharged: row.fee_charged,
    resourceFee: row.resource_fee,
    instructions: row.instructions,
    diskReadBytes: row.disk_read_bytes,
    writeBytes: row.write_bytes,
    resultMetaXdr: row.result_meta_xdr,
    capturedAt: row.captured_at,
    ...(row.decode_error !== null ? { decodeError: row.decode_error } : {}),
  };
}

interface StreamStateRow {
  key: string;
  cursor: string;
  ledger: number;
  updated_at: string;
  latest_ledger: number | null;
  latest_ledger_seen_at: string | null;
  failed_at: string | null;
  last_error: string | null;
}

interface IngestGapRow {
  stream_key: string;
  contract_id: string;
  from_ledger: number;
  to_ledger: number;
  detected_at: string;
  backfilled: number;
}

function streamStateOf(row: StreamStateRow): StreamState {
  return {
    key: row.key,
    cursor: row.cursor,
    ledger: row.ledger,
    updatedAt: row.updated_at,
    ...(row.latest_ledger !== null ? { latestLedger: row.latest_ledger } : {}),
    ...(row.latest_ledger_seen_at !== null ? { latestLedgerSeenAt: row.latest_ledger_seen_at } : {}),
    ...(row.failed_at != null ? { failedAt: row.failed_at, ...(row.last_error != null ? { lastError: row.last_error } : {}) } : {}),
  };
}
