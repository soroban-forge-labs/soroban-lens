import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { decodeContractCursor, encodeContractCursor } from './contract-cursor.js';
import { existsSync, mkdirSync, statSync, createWriteStream, openSync, writeSync, closeSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { decodeEvent, topicKey, topicType, extractAddresses, parseMuxedAddress, transferToMuxedId } from './decode.js';
import { decodeTypedFields, decoderFromRecord, validateTypedFieldQuery } from './typed-fields.js';
import { encodeXdrColumn, decompressXdrColumn } from './xdr-compression.js';
import type { Logger } from './logger.js';
import { LATEST_SCHEMA_VERSION, MIGRATIONS } from './schema.js';
import {
  normaliseLimit,
  MAX_QUERY_CONTRACT_IDS,
  resolvePruneFilter,
  type EventStore,
  type PruneFilter,
  type PruneToSizeResult,
  type ResolvedPruneFilter,
} from './store.js';
import type {
  ContractSpecRecord,
  AddressContractSummary,
  ContractPage,
  ContractSummary,
  DecodedValue,
  EventPage,
  EventQuery,
  LensEvent,
  ListTopicsOptions,
  RawEventInput,
  StoreStats,
  StreamState,
  TimeBucket,
  TimeBucketCount,
  TopicCount,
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

export class SqliteEventStore implements EventStore {
  readonly #db: DatabaseSync;
  readonly #path: string;
  readonly #log: Logger;
  readonly #countCacheTtlMs: number;
  readonly #now: () => number;
  readonly #sizeTargetBytes: number | undefined;
  readonly #typedFieldIndex: boolean;
  readonly #readOnly: boolean;
  readonly #lockPath: string | null;
  readonly #countCache = new Map<string, { total: number; expiresAt: number }>();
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
    const readOnly = options.readOnly === true && options.path !== ':memory:';
    this.#readOnly = readOnly;
    if (options.path !== ':memory:' && !readOnly) mkdirSync(dirname(options.path), { recursive: true });

    // #367: a single writer per SQLite file. Two indexers on one database
    // produce busy errors and interleaved cursors, so the second one is
    // refused up front with a message that says what to do about it. Skipped
    // for :memory: (nothing to share) and read-only opens (the API must be
    // able to read while the indexer holds the lock).
    this.#lockPath = options.path !== ':memory:' && !readOnly ? `${options.path}.lock` : null;
    if (this.#lockPath) acquireLock(this.#lockPath, options.path);

    try {
      this.#db = new DatabaseSync(options.path, readOnly ? { readOnly: true } : {});
    } catch (error) {
      // The lock was taken before the connection opened; a failed open must
      // not leave a lock file behind for a process that never got a handle.
      if (this.#lockPath) releaseLock(this.#lockPath);
      throw error;
    }

    try {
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
      this.#db.exec('PRAGMA busy_timeout = 5000');

      this.#searchAvailable = options.forceDisableFts5 ? false : this.#hasFts5();
      if (options.migrateOnOpen !== false && !readOnly) this.#migrateSync();
    } catch (error) {
      // A rejected open — a newer schema (#161), a corrupt file — must not
      // leak the connection: the handle keeps the file locked on Windows.
      this.#db.close();
      if (this.#lockPath) releaseLock(this.#lockPath);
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
    if (pending.length === 0) return;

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
    this.#statements = null;
  }

  #prepared(): Statements {
    this.#statements ??= buildStatements(this.#db);
    return this.#statements;
  }

  async insertEvents(events: RawEventInput[]): Promise<number> {
    this.#ensureWritable('insertEvents');
    return this.insertDecoded(events.map((e) => decodeEvent(e)));
  }

  async insertDecoded(events: LensEvent[]): Promise<number> {
    this.#ensureWritable('insertDecoded');
    if (events.length === 0) return 0;
    const stmt = this.#prepared().insert;
    const decoders = new Map<string, ReturnType<typeof decoderFromRecord>>();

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
      for (const e of events) {
        const result = stmt.run(...insertParams(e));
        const changed = Number(result.changes ?? 0);
        inserted += changed;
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
            let decoder = decoders.get(e.contractId);
            if (!decoders.has(e.contractId)) {
              decoder = this.#typedDecoder(await this.getContractSpec(e.contractId));
              decoders.set(e.contractId, decoder);
            }
            const fields = decodeTypedFields(decoder ?? null, e);
            for (const field of fields) {
              this.#prepared().insertTypedField.run(
                e.id,
                field.name,
                field.type,
                field.textValue,
                field.numericValue,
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

  #typedDecoder(record: ContractSpecRecord | null): ReturnType<typeof decoderFromRecord> {
    try {
      return decoderFromRecord(record);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.#log.warn('typed_field_spec_invalid', `could not index typed fields: ${reason}`, {
        contractId: record?.contractId ?? 'unknown',
      });
      return null;
    }
  }

  async getEvent(id: string): Promise<LensEvent | null> {
    const row = this.#prepared().byId.get(id) as unknown as EventRow | undefined;
    return row ? rowToEvent(row) : null;
  }

  async queryEvents(query: EventQuery): Promise<EventPage> {
    if (query.search && !this.#searchAvailable) {
      throw new Error(
        'search requires the FTS5 SQLite extension, which this build does not have ' +
          '(this is a build-time property of node:sqlite, not something a query can work around). ' +
          'Everything else in this query would have worked fine without `search`.',
      );
    }
    const limit = normaliseLimit(query.limit);
    const order = query.order === 'asc' ? 'ASC' : 'DESC';
    const backward = query.direction === 'backward';
    const where = buildWhere(query);
    const { total, isEstimate } = query.skipTotal
      ? { total: 0, isEstimate: false }
      : this.#countCached(where);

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
      events: page.map(rowToEvent),
      nextCursor,
      prevCursor,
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
         ${c ? 'WHERE last_ledger < ? OR (last_ledger = ? AND contract_id > ?)' : ''}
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
        `SELECT topic0 AS topic, COUNT(*) AS count
         FROM events
         WHERE topic0 IS NOT NULL
         GROUP BY topic0
         ORDER BY count DESC, topic ASC
         LIMIT ?`,
      )
      .all(normaliseLimit(limit)) as { topic: string; count: number }[];
    return rows.map((r) => ({ topic: r.topic, count: r.count }));
  }

  async countByTimeBucket(query: EventQuery, bucket: TimeBucket): Promise<TimeBucketCount[]> {
    const width = BUCKET_SECONDS[bucket];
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

  async getStats(): Promise<StoreStats> {
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS event_count,
                COUNT(DISTINCT contract_id) AS