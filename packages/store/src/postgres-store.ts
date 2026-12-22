import { createReadStream, createWriteStream } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { decodeContractCursor, encodeContractCursor } from './contract-cursor.js';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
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
import { decodeTypedFields, validateTypedFieldQuery, decoderFromRecord } from './typed-fields.js';
import { ContractSpecTimeline, executableUpdateWasmHash } from './spec.js';
import {
  isVersionedSpec,
  planSpecVersion,
  redundantSpecVersions,
  specVersionFromRow,
  upgradeStartLedger,
  type StoredSpecVersion,
} from './spec-versions.js';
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
import { LATEST_SCHEMA_VERSION } from './schema.js';
import { POSTGRES_MIGRATIONS } from './postgres-schema.js';
import { LENS_VERSION } from './lens-version.js';
import {
  normaliseLimit,
  MAX_QUERY_CONTRACT_IDS,
  resolvePruneFilter,
  streamEventsViaPaging,
  type EventStore,
  type PruneFilter,
  type PruneToSizeResult,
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
  TransactionRecord,
  TopicCount,
  AggregateOp,
  AggregateResult,
  SavedQuery,
  ContractStorageStats,
  StoreStatsOptions,
} from './types.js';

/**
 * The slice of `pg` this store uses. Declared here rather than imported so the
 * package compiles, and its offline test suite runs, without `pg` installed —
 * it is an optional peer dependency, loaded only when a Postgres store is
 * actually opened.
 */
export interface PgQueryResult {
  rows: Record<string, unknown>[];
  rowCount: number | null;
}
export interface PgQueryable {
  query(text: string, values?: unknown[]): Promise<PgQueryResult>;
}
export interface PgClient extends PgQueryable {
  release(error?: Error | boolean): void;
}
export interface PgPool extends PgQueryable {
  connect(): Promise<PgClient>;
  end(): Promise<void>;
}

export interface PostgresStoreOptions {
  /** `postgres://user:pass@host:5432/db`. Required unless `pool` is given. */
  connectionString?: string;
  /** An existing pool to use instead of opening one. It is not ended by `close()`. */
  pool?: PgPool;
  /**
   * Keep every table in this schema (created if missing) instead of `public`.
   * Only honoured together with `connectionString`. Lets several stores — or a
   * test run — share one database without seeing each other's rows.
   */
  schema?: string;
  /** Maximum pool size when opening one. Defaults to the `pg` default (10). */
  max?: number;
  /**
   * `postgres://user:pass@replica-host:5432/db` for a read replica (#403).
   * When set, every read-only query (`getEvent`, `queryEvents`,
   * `listContracts`, stats, etc.) runs against this pool instead of the
   * primary, so reporting/analytics traffic does not compete with the
   * indexer's writes. Writes, transactions and migrations always use the
   * primary pool. Falls back to the primary pool when unset — replica lag
   * means a read right after a write can observe stale data, which is an
   * accepted tradeoff for callers that opt in.
   */
  replicaConnectionString?: string;
  /** An existing pool to use for reads instead of opening one from `replicaConnectionString`. Not ended by `close()`. */
  replicaPool?: PgPool;
  /** Maximum pool size for the replica pool when opening one. Defaults to `max`. */
  replicaMax?: number;
  /** Run migrations on connect. Defaults to true. */
  migrateOnOpen?: boolean;
  /** Structured logger for migration events. Defaults to a no-op. */
  log?: Logger;
  /** How long a filtered COUNT(*) is reused, in ms; see `SqliteStoreOptions.countCacheTtlMs`. Defaults to 2000. */
  countCacheTtlMs?: number;
  /** Clock for the count cache's TTL, swappable in tests. Defaults to Date.now. */
  now?: () => number;
  /** Prune oldest ledgers when `sizeBytes + walSizeBytes` exceeds this. Optional. */
  maxSizeBytes?: number;
  /** Persist typed fields for equality/range filters. Disabled by default. */
  typedFieldIndex?: boolean;
  /**
   * How long `acquireAdvisoryLock` waits for the lock before rejecting, in ms.
   * Defaults to waiting indefinitely (the standby behaviour of #366).
   */
  advisoryLockTimeoutMs?: number;
}

const noopLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** Serialises concurrent migrators (two indexers starting together). */
const MIGRATION_LOCK_KEY = 7_265_810_221;

const SCHEMA_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

import { assertTransactionSources, type TransactionSource } from './transaction-sources.js';

async function loadPg(): Promise<{ Pool: new (config: Record<string, unknown>) => PgPool }> {
  // A variable specifier keeps TypeScript from resolving 'pg' at build time.
  const specifier = 'pg';
  let mod: { Pool?: unknown; default?: { Pool?: unknown } };
  try {
    mod = (await import(specifier)) as typeof mod;
  } catch (cause) {
    throw new Error(
      "The Postgres backend needs the 'pg' package, which is an optional peer dependency: run `npm install pg`.",
      { cause },
    );
  }
  const Pool = mod.Pool ?? mod.default?.Pool;
  if (typeof Pool !== 'function') throw new Error("the 'pg' package did not export a Pool");
  return { Pool: Pool as new (config: Record<string, unknown>) => PgPool };
}

/**
 * Postgres-backed `EventStore` (#22).
 *
 * Implements the same trait as `SqliteEventStore`, so nothing above Module 2
 * changes. Decoding is backend-independent: rows are produced by `decodeEvent`
 * and read back into the same `LensEvent` shape.
 *
 * Open one with {@link PostgresEventStore.connect}; the constructor is for a
 * caller that already owns a pool and has migrated it.
 */
export class PostgresEventStore implements EventStore {
  readonly backend = 'postgres' as const;
  readonly #pool: PgPool;
  readonly #readPool: PgPool;
  readonly #ownsPool: boolean;
  readonly #ownsReadPool: boolean;
  readonly #log: Logger;
  readonly #countCacheTtlMs: number;
  readonly #now: () => number;
  readonly #maxSizeBytes: number | undefined;
  readonly #typedFieldIndex: boolean;
  readonly #advisoryLockTimeoutMs: number | undefined;
  readonly #countCache = new Map<string, { total: number; expiresAt: number }>();
  #perContractCache:
    | { value: { perContract: ContractStorageStats[]; perContractComputedAt: string }; expiresAt: number }
    | undefined;

  constructor(
    pool: PgPool,
    options: PostgresStoreOptions = {},
    ownsPool = false,
    readPool?: PgPool,
    ownsReadPool = false,
  ) {
    this.#pool = pool;
    this.#ownsPool = ownsPool;
    this.#readPool = readPool ?? pool;
    this.#ownsReadPool = ownsReadPool;
    this.#log = options.log ?? noopLogger;
    this.#countCacheTtlMs = options.countCacheTtlMs ?? 2000;
    this.#now = options.now ?? Date.now;
    this.#maxSizeBytes = options.maxSizeBytes;
    this.#typedFieldIndex = options.typedFieldIndex ?? false;
    this.#advisoryLockTimeoutMs = options.advisoryLockTimeoutMs;
  }

  /** Open a pool, apply pending migrations (unless disabled) and return the store. */
  static async connect(options: PostgresStoreOptions): Promise<PostgresEventStore> {
    let pool: PgPool;
    let ownsPool = false;

    if (options.pool) {
      pool = options.pool;
    } else {
      if (!options.connectionString) {
        throw new Error('PostgresEventStore.connect needs a `connectionString` or a `pool`');
      }
      if (options.schema !== undefined && !SCHEMA_NAME.test(options.schema)) {
        throw new Error(`invalid schema name "${options.schema}": use letters, digits and underscores`);
      }
      const { Pool } = await loadPg();
      const base: Record<string, unknown> = {
        connectionString: options.connectionString,
        ...(options.max !== undefined ? { max: options.max } : {}),
      };
      if (options.schema) {
        const admin = new Pool({ ...base, max: 1 });
        try {
          await admin.query(`CREATE SCHEMA IF NOT EXISTS "${options.schema}"`);
        } finally {
          await admin.end();
        }
        // public stays on the path so extensions installed there (pg_trgm) resolve.
        pool = new Pool({ ...base, options: `-c search_path="${options.schema}",public` });
      } else {
        pool = new Pool(base);
      }
      ownsPool = true;
    }

    let readPool: PgPool | undefined;
    let ownsReadPool = false;
    if (options.replicaPool) {
      readPool = options.replicaPool;
    } else if (options.replicaConnectionString) {
      const { Pool } = await loadPg();
      readPool = new Pool({
        connectionString: options.replicaConnectionString,
        ...(options.replicaMax !== undefined
          ? { max: options.replicaMax }
          : options.max !== undefined
            ? { max: options.max }
            : {}),
        ...(options.schema ? { options: `-c search_path="${options.schema}",public` } : {}),
      });
      ownsReadPool = true;
    }

    const store = new PostgresEventStore(pool, options, ownsPool, readPool, ownsReadPool);
    if (options.migrateOnOpen !== false) {
      try {
        await store.migrate();
      } catch (error) {
        await store.close();
        throw error;
      }
    }
    return store;
  }

  // ---------------------------------------------------------------------------
  // transactions and migrations
  // ---------------------------------------------------------------------------

  async #tx<T>(fn: (client: PgQueryable) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      try {
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    } finally {
      client.release();
    }
  }

  async migrate(): Promise<void> {
    await this.#tx(async (db) => {
      await db.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await db.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version    INTEGER PRIMARY KEY,
          name       TEXT NOT NULL,
          applied_at TEXT NOT NULL
        )
      `);
      const applied = new Set(
        (await db.query('SELECT version FROM schema_migrations')).rows.map((r) => Number(r['version'])),
      );
      // Same refusal as the SQLite store (#161): a database migrated by a
      // newer soroban-lens has versions this build cannot parse.
      const newestApplied = Math.max(0, ...applied);
      if (newestApplied > LATEST_SCHEMA_VERSION) {
        throw new Error(
          `database schema is v${newestApplied}, but this build only knows migrations up to v${LATEST_SCHEMA_VERSION} — upgrade soroban-lens to open this database`,
        );
      }
      const pending = POSTGRES_MIGRATIONS.filter((m) => !applied.has(m.version)).sort(
        (a, b) => a.version - b.version,
      );

      for (const migration of pending) {
        let skipped = false;
        if (migration.optional) {
          // A savepoint, so a failed optional step does not poison the transaction.
          await db.query('SAVEPOINT optional_migration');
          try {
            await db.query(migration.up);
            await db.query('RELEASE SAVEPOINT optional_migration');
          } catch (error) {
            await db.query('ROLLBACK TO SAVEPOINT optional_migration');
            skipped = true;
            const reason = error instanceof Error ? error.message : String(error);
            this.#log.warn(
              'migration_skipped',
              `skipped migration ${migration.version} (${migration.name}): ${reason}. Search still works, without its trigram index.`,
              { version: migration.version, name: migration.name },
            );
          }
        } else {
          await db.query(migration.up);
        }
        if (!skipped) {
          this.#log.info('migration_applied', `applied migration ${migration.version}: ${migration.name}`, {
            version: migration.version,
            name: migration.name,
          });
        }
        await db.query('INSERT INTO schema_migrations (version, name, applied_at) VALUES ($1, $2, $3)', [
          migration.version,
          migration.name,
          new Date().toISOString(),
        ]);
      }
    });
  }

  async migrateDown(toVersion: number): Promise<number[]> {
    return this.#tx(async (db) => {
      await db.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      const applied = (
        await db.query('SELECT version, name FROM schema_migrations ORDER BY version DESC')
      ).rows
        .map((r) => ({ version: Number(r['version']), name: String(r['name']) }))
        .filter((m) => m.version > toVersion);

      if (applied.length === 0) return [];

      // All-or-nothing, as in the SQLite store: refuse up front rather than
      // roll back half of a range.
      const byVersion = new Map(POSTGRES_MIGRATIONS.map((m) => [m.version, m]));
      const missing = applied.filter((m) => !byVersion.get(m.version)?.down);
      if (missing.length > 0) {
        throw new Error(
          `cannot roll back: migration ${missing[0]!.version} (${missing[0]!.name}) has no down SQL. ` +
            `Nothing was rolled back.`,
        );
      }

      for (const { version } of applied) {
        const migration = byVersion.get(version)!;
        await db.query(migration.down!);
        await db.query('DELETE FROM schema_migrations WHERE version = $1', [version]);
        this.#log.info('migration_rolled_back', `rolled back migration ${version}: ${migration.name}`, {
          version,
          name: migration.name,
        });
      }
      return applied.map((m) => m.version);
    });
  }

  // ---------------------------------------------------------------------------
  // writes
  // ---------------------------------------------------------------------------

  async insertEvents(events: RawEventInput[]): Promise<number> {
    if (events.length === 0) return 0;
    const decoded: LensEvent[] = [];
    const quarantined: { raw: RawEventInput; error: string }[] = [];
    for (const raw of events) {
      try {
        decoded.push(decodeEvent(raw));
      } catch (error) {
        // #375: an event whose XDR cannot be parsed at all must not block the
        // page it arrived on. Park it with its payload and error, carry on.
        quarantined.push({ raw, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (quarantined.length > 0) {
      await this.#tx(async (db) => {
        for (const item of quarantined) await this.#quarantine(db, item.raw, item.error);
      });
      for (const item of quarantined) {
        this.#log.warn('event_quarantined', `quarantined event ${item.raw.id}: ${item.error}`, {
          eventId: item.raw.id,
          contractId: item.raw.contractId,
          ledger: item.raw.ledger,
        });
      }
    }
    return this.insertDecoded(decoded);
  }

  /** Store an undecodable raw event with its payload and error, idempotently. */
  async #quarantine(db: PgQueryable, raw: RawEventInput, error: string): Promise<void> {
    await db.query(
      `INSERT INTO quarantine_events
         (id, contract_id, ledger, ledger_closed_at, closed_at_unix, tx_hash,
          transaction_index, operation_index, raw_xdr, error, quarantined_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (id) DO NOTHING`,
      [
        raw.id,
        raw.contractId,
        raw.ledger,
        raw.ledgerClosedAt,
        Math.floor((Date.parse(raw.ledgerClosedAt) || 0) / 1000),
        raw.txHash,
        raw.transactionIndex,
        raw.operationIndex,
        JSON.stringify({ topic: raw.topic, value: raw.value }),
        error,
        new Date().toISOString(),
      ],
    );
  }

  async insertDecoded(events: LensEvent[]): Promise<number> {
    if (events.length === 0) return 0;

    // One transaction per batch: an interrupted batch leaves no partial page,
    // and Module 1 replays it on restart.
    return this.#tx(async (db) => {
      let inserted = 0;
      const timelines = new Map<string, ContractSpecTimeline>();
      const insertedEvents: LensEvent[] = [];
      const decoders = new Map<string, ReturnType<typeof decoderFromRecord>>();
      const summaryDeltas = new Map<
        string,
        { contractId: string; eventCount: number; firstLedger: number; lastLedger: number; lastSeenAt: string }
      >();

      // #402: insert in one multi-row statement per chunk instead of one
      // round trip per event — the bulk-insert path the issue asked for.
      // `insertedIds` tells us which rows actually landed (vs. ON CONFLICT
      // skips) so the per-event follow-up work below only runs for those.
      const BULK_CHUNK = 500;
      const insertedIds = new Set<string>();
      for (let start = 0; start < events.length; start += BULK_CHUNK) {
        const chunk = events.slice(start, start + BULK_CHUNK);
        const sql = chunk.length === 1 ? INSERT_EVENT : buildBulkInsert(chunk.length);
        const params = chunk.flatMap((e) => insertParams(e));
        const result =
          chunk.length === 1
            ? await db.query(INSERT_EVENT + ' RETURNING id', params)
            : await db.query(sql, params);
        for (const row of result.rows) insertedIds.add(String(row['id']));
      }
      inserted = insertedIds.size;

      for (const e of events) {
        if (insertedIds.has(e.id)) {
          insertedEvents.push(e);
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
          await this.#insertAddresses(db, e.id, e);
          if (this.#typedFieldIndex) {
            // #157: the spec live at this event's ledger, not the newest one.
            let timeline = timelines.get(e.contractId);
            if (!timeline) {
              timeline = await this.#specTimeline(db, e.contractId);
              timelines.set(e.contractId, timeline);
            }
            for (const field of decodeTypedFields(timeline.at(e.ledger), e)) {
              await db.query(
                `INSERT INTO typed_event_fields (event_id, field_name, field_type, text_value, numeric_value, decimal_value)
                 VALUES ($1, $2, $3, $4, $5, $6::NUMERIC) ON CONFLICT DO NOTHING`,
                [e.id, field.name, field.type, field.textValue, field.numericValue, field.decimalValue],
              );
            }
          }
        }
      }
      const deltas = [...summaryDeltas.values()];
      if (deltas.length > 0) {
        await db.query(
          `INSERT INTO contract_summaries (contract_id, event_count, first_ledger, last_ledger, last_seen_at)
           SELECT delta.contract_id, delta.event_count, delta.first_ledger, delta.last_ledger, delta.last_seen_at
             FROM unnest($1::text[], $2::integer[], $3::integer[], $4::integer[], $5::text[])
                  AS delta(contract_id, event_count, first_ledger, last_ledger, last_seen_at)
           ON CONFLICT (contract_id) DO UPDATE SET
             event_count = contract_summaries.event_count + EXCLUDED.event_count,
             first_ledger = LEAST(contract_summaries.first_ledger, EXCLUDED.first_ledger),
             last_ledger = GREATEST(contract_summaries.last_ledger, EXCLUDED.last_ledger),
             last_seen_at = GREATEST(contract_summaries.last_seen_at, EXCLUDED.last_seen_at)`,
          [
            deltas.map((delta) => delta.contractId),
            deltas.map((delta) => delta.eventCount),
            deltas.map((delta) => delta.firstLedger),
            deltas.map((delta) => delta.lastLedger),
            deltas.map((delta) => delta.lastSeenAt),
          ],
        );
      }
      // #395: checksum the raw XDR this batch actually wrote, in the same transaction.
      if (insertedEvents.length > 0) {
        await db.query(
          'INSERT INTO insert_batches (event_ids_json, event_count, checksum, created_at) VALUES ($1, $2, $3, $4)',
          [
            JSON.stringify(insertedEvents.map((e) => e.id)),
            insertedEvents.length,
            batchChecksum(insertedEvents),
            new Date().toISOString(),
          ],
        );
      }
      return inserted;
    });
  }

  /** Mirrors `SqliteEventStore`: topics beyond the indexed four still get a `topicN` position. */
  async #insertAddresses(db: PgQueryable, eventId: string, e: LensEvent): Promise<void> {
    const insert = (address: string, position: string, muxedId: string | null): Promise<PgQueryResult> =>
      db.query(
        `INSERT INTO event_addresses (event_id, address, position, muxed_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (event_id, address, position) DO UPDATE SET muxed_id = EXCLUDED.muxed_id
         WHERE EXCLUDED.muxed_id IS NOT NULL AND event_addresses.muxed_id IS DISTINCT FROM EXCLUDED.muxed_id`,
        [eventId, address, position, muxedId],
      );
    const muxedId = transferToMuxedId(e);
    for (const [i, topicXdr] of e.topicsXdr.entries()) {
      for (const address of extractAddresses(topicXdr)) {
        await insert(address, `topic${i}`, i === 2 ? muxedId : null);
      }
    }
    for (const address of extractAddresses(e.valueXdr)) await insert(address, 'value', null);
    for (const [i, topic] of e.topics.entries()) {
      const key = i >= 4 ? topicKey(topic) : null;
      if (key === null) continue;
      await db.query(
        'INSERT INTO event_topics (event_id, position, topic, type) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
        [eventId, i, key, topicType(topic)],
      );
    }
  }

  /** Every spec the contract has had, for typed-field indexing (#156, #157). */
  async #specTimeline(db: PgQueryable, contractId: string): Promise<ContractSpecTimeline> {
    const { rows } = await db.query('SELECT * FROM contract_specs WHERE contract_id = $1', [contractId]);
    return ContractSpecTimeline.build(
      rows[0] ? contractSpecFromRow(rows[0]) : null,
      await readSpecVersions(db, contractId),
      (error, wasmHash) => {
        const reason = error instanceof Error ? error.message : String(error);
        this.#log.warn('typed_field_spec_invalid', `could not index typed fields: ${reason}`, {
          contractId,
          ...(wasmHash !== undefined ? { wasmHash } : {}),
        });
      },
    );
  }

  // ---------------------------------------------------------------------------
  // reads
  // ---------------------------------------------------------------------------

  async getEvent(id: string): Promise<LensEvent | null> {
    const { rows } = await this.#readPool.query('SELECT * FROM events WHERE id = $1', [id]);
    return rows[0] ? rowToEvent(rows[0]) : null;
  }

  async queryEvents(query: EventQuery): Promise<EventPage> {
    validateTypedSort(query);
    const limit = normaliseLimit(query.limit);
    const order = query.order === 'asc' ? 'ASC' : 'DESC';
    const backward = query.direction === 'backward';
    const where = buildWhere(query);
    const { total, isEstimate } = query.skipTotal
      ? { total: 0, isEstimate: false }
      : await this.#countCached(where);
    if (query.sortTypedField !== undefined) {
      return this.#queryByTypedField(query, where, limit, order, total, isEstimate);
    }

    // Keyset pagination on the event id, which `COLLATE "C"` makes sort
    // chronologically — see postgres-schema.ts. Same semantics as the SQLite
    // store: paging backward scans against `order` and flips the rows back.
    const afterOp = order === 'DESC' ? '<' : '>';
    const beforeOp = order === 'DESC' ? '>' : '<';
    const scanOrder = backward ? (order === 'DESC' ? 'ASC' : 'DESC') : order;
    const values: unknown[] = [...where.values];
    let keyset = '';
    if (query.cursor) {
      values.push(query.cursor);
      keyset = `${where.clause ? 'AND' : 'WHERE'} id ${backward ? beforeOp : afterOp} $${values.length}`;
    }
    values.push(limit + 1);
    const { rows } = await this.#readPool.query(
      `SELECT * FROM events ${where.clause} ${keyset} ORDER BY id ${scanOrder} LIMIT $${values.length}`,
      values,
    );

    const hasMore = rows.length > limit;
    const scanned = hasMore ? rows.slice(0, limit) : rows;
    const page = backward ? scanned.reverse() : scanned;
    const first = page[0] ? String(page[0]['id']) : undefined;
    const lastRow = page.at(-1);
    const last = lastRow ? String(lastRow['id']) : undefined;

    const nextCursor = backward
      ? last !== undefined && (await this.#existsBeyond(where, afterOp, last))
        ? last
        : null
      : hasMore
        ? (last ?? null)
        : null;
    const prevCursor = backward
      ? hasMore
        ? (first ?? null)
        : null
      : first !== undefined && (await this.#existsBeyond(where, beforeOp, first))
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

  /** #398: mirrors `SqliteEventStore`: ordered by one typed field, ties by event id. */
  async #queryByTypedField(
    query: EventQuery,
    where: { clause: string; values: unknown[] },
    limit: number,
    order: 'ASC' | 'DESC',
    total: number,
    isEstimate: boolean,
  ): Promise<EventPage> {
    const numeric = typedSortIsNumeric(query);
    const column = numeric ? 'f.numeric_value' : 'f.text_value';
    const conditions = where.clause ? [where.clause.replace(/^\s*WHERE\s+/i, '')] : [];
    const values: unknown[] = [...where.values];
    const param = (value: unknown, cast = ''): string => {
      values.push(value);
      return `$${values.length}${cast}`;
    };
    conditions.push(`f.field_name = ${param(query.sortTypedField)}`);
    if (numeric) conditions.push('f.numeric_value IS NOT NULL');
    if (query.cursor) {
      const cursor = decodeTypedSortCursor(query.cursor, numeric);
      const op = order === 'DESC' ? '<' : '>';
      conditions.push(
        `(${column}, f.event_id) ${op} (${param(cursor.value, numeric ? '::BIGINT' : '')}, ${param(cursor.id)})`,
      );
    }
    const limitParam = param(limit + 1);
    const { rows } = await this.#pool.query(
      `SELECT e.*, ${column}::text AS sort_value
       FROM typed_event_fields f JOIN events e ON e.id = f.event_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY ${column} ${order}, f.event_id ${order}
       LIMIT ${limitParam}`,
      values,
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page.at(-1);
    return {
      events: page.map(rowToEvent),
      nextCursor: hasMore && last ? encodeTypedSortCursor(String(last['sort_value']), String(last['id'])) : null,
      prevCursor: null,
      total,
      ...(isEstimate ? { totalIsEstimate: true as const } : {}),
    };
  }

  /** Is there any matching row past `id` in the direction of `op`? */
  async #existsBeyond(
    where: { clause: string; values: unknown[] },
    op: '<' | '>',
    id: string,
  ): Promise<boolean> {
    const values = [...where.values, id];
    const { rows } = await this.#readPool.query(
      `SELECT 1 FROM events ${where.clause} ${where.clause ? 'AND' : 'WHERE'} id ${op} $${values.length} LIMIT 1`,
      values,
    );
    return rows.length > 0;
  }

  async countByTimeBucket(query: EventQuery, bucket: TimeBucket): Promise<TimeBucketCount[]> {
    const width = { minute: 60, hour: 3600, day: 86400 }[bucket];
    const rollup = bucket === 'day' ? rollupFilter(query) : null;
    if (rollup) return this.#countByDayFromRollup(rollup);
    const where = buildWhere(query);
    // Integer division on BIGINT floors for the non-negative epochs stored here,
    // matching the SQLite store's bucket starts exactly.
    const { rows } = await this.#readPool.query(
      `SELECT (closed_at_unix / ${width}) * ${width} AS start, COUNT(*)::int AS count,
              MIN(ledger) AS first_ledger, MAX(ledger) AS last_ledger
       FROM events
       ${where.clause}
       GROUP BY start
       ORDER BY start ASC`,
      where.values,
    );
    return rows.map((r) => ({
      start: Number(r['start']),
      count: Number(r['count']),
      firstLedger: Number(r['first_ledger']),
      lastLedger: Number(r['last_ledger']),
    }));
  }

  /** #400: day buckets read from event_daily_counts instead of the events table. */
  async #countByDayFromRollup(filter: { contractIds: string[] | null; topic: string | null }): Promise<TimeBucketCount[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    if (filter.contractIds !== null) {
      if (filter.contractIds.length === 0) return [];
      values.push(filter.contractIds);
      conditions.push(`contract_id = ANY($${values.length}::text[])`);
    } else {
      conditions.push('contract_id NOT IN (SELECT contract_id FROM hidden_contracts)');
    }
    if (filter.topic !== null) {
      values.push(filter.topic);
      conditions.push(`topic = $${values.length}`);
    }
    const { rows } = await this.#pool.query(
      `SELECT day * ${ROLLUP_DAY_SECONDS} AS start, SUM(event_count)::int AS count,
              MIN(first_ledger) AS first_ledger, MAX(last_ledger) AS last_ledger
       FROM event_daily_counts
       ${conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''}
       GROUP BY day
       ORDER BY day ASC`,
      values,
    );
    return rows.map((r) => ({
      start: Number(r['start']),
      count: Number(r['count']),
      firstLedger: Number(r['first_ledger']),
      lastLedger: Number(r['last_ledger']),
    }));
  }

  /** #399: mirrors `SqliteEventStore.listTypedFieldValues`. */
  async listTypedFieldValues(query: TypedFieldValuesQuery): Promise<TypedFieldValuesPage> {
    validateTypedFieldValuesQuery(query);
    const limit = typedFieldValuesLimit(query.limit);
    const values: unknown[] = [query.contractId, query.eventName, query.field];
    let having = '';
    if (query.cursor) {
      const cursor = decodeValuesCursor(query.cursor);
      values.push(cursor.count, cursor.value);
      having = `HAVING COUNT(*) < $4 OR (COUNT(*) = $4 AND f.text_value COLLATE "C" > $5)`;
    }
    values.push(limit + 1);
    const { rows } = await this.#pool.query(
      `SELECT f.text_value AS value, COUNT(*)::int AS count
       FROM typed_event_fields f JOIN events e ON e.id = f.event_id
       WHERE e.contract_id = $1 AND e.topic0 = $2 AND f.field_name = $3
       GROUP BY f.text_value
       ${having}
       ORDER BY count DESC, f.text_value COLLATE "C" ASC
       LIMIT $${values.length}`,
      values,
    );
    const hasMore = rows.length > limit;
    const page = (hasMore ? rows.slice(0, limit) : rows).map((r) => ({
      value: String(r['value']),
      count: Number(r['count']),
    }));
    const last = page.at(-1);
    return { values: page, nextCursor: hasMore && last ? encodeValuesCursor(last.count, last.value) : null };
  }

  /** #389: mirrors `SqliteEventStore.hideContract`. */
  async hideContract(contractId: string): Promise<boolean> {
    if (!contractId) throw new RangeError('contractId is required');
    const result = await this.#pool.query(
      'INSERT INTO hidden_contracts (contract_id, hidden_at) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [contractId, new Date(this.#now()).toISOString()],
    );
    this.#countCache.clear();
    return (result.rowCount ?? 0) > 0;
  }

  async unhideContract(contractId: string): Promise<boolean> {
    const result = await this.#pool.query('DELETE FROM hidden_contracts WHERE contract_id = $1', [contractId]);
    this.#countCache.clear();
    return (result.rowCount ?? 0) > 0;
  }

  async listHiddenContracts(): Promise<{ contractId: string; hiddenAt: string }[]> {
    const { rows } = await this.#pool.query(
      'SELECT contract_id, hidden_at FROM hidden_contracts ORDER BY contract_id COLLATE "C"',
    );
    return rows.map((r) => ({ contractId: String(r['contract_id']), hiddenAt: String(r['hidden_at']) }));
  }

  /** #400: the rollup rows, optionally for one contract. */
  async listDailyRollup(contractId?: string): Promise<DailyRollupRow[]> {
    const { rows } = await this.#pool.query(
      `SELECT contract_id, topic, day, event_count, first_ledger, last_ledger
       FROM event_daily_counts
       ${contractId !== undefined ? 'WHERE contract_id = $1' : ''}
       ORDER BY contract_id COLLATE "C", topic COLLATE "C", day`,
      contractId !== undefined ? [contractId] : [],
    );
    return rows.map((r) => ({
      contractId: String(r['contract_id']),
      topic: String(r['topic']),
      day: Number(r['day']),
      count: Number(r['event_count']),
      firstLedger: Number(r['first_ledger']),
      lastLedger: Number(r['last_ledger']),
    }));
  }

  /** #400: recompute the whole rollup from the events table. Returns the row count. */
  async rebuildDailyRollup(): Promise<number> {
    return this.#tx(async (db) => {
      await db.query('DELETE FROM event_daily_counts');
      await db.query(
        `INSERT INTO event_daily_counts (contract_id, topic, day, event_count, first_ledger, last_ledger)
         SELECT contract_id, COALESCE(topic0, ''), closed_at_unix / ${ROLLUP_DAY_SECONDS}, COUNT(*), MIN(ledger), MAX(ledger)
           FROM events
          GROUP BY contract_id, COALESCE(topic0, ''), closed_at_unix / ${ROLLUP_DAY_SECONDS}`,
      );
      const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM event_daily_counts');
      return Number(rows[0]?.['n'] ?? 0);
    });
  }

  async aggregateTypedField(
    query: EventQuery,
    fieldName: string,
    op: AggregateOp,
    bucket?: TimeBucket,
  ): Promise<AggregateResult> {
    const { clause, values } = buildWhere({
      ...query,
      typedField: undefined,
      typedValue: undefined,
      typedGt: undefined,
      typedGte: undefined,
      typedLt: undefined,
      typedLte: undefined,
    });
    values.push(fieldName);
    const width = { minute: 60, hour: 3600, day: 86400 }[bucket ?? 'minute'];
    const whereSql = clause
      ? `WHERE tef.field_name = $${values.length} AND ${clause.slice(7)}`
      : `WHERE tef.field_name = $${values.length}`;
    const numeric = `tef.text_value ~ '^-?[0-9]+$'`;
    const from = 'FROM typed_event_fields tef JOIN events e ON e.id = tef.event_id';

    if (op === 'count') {
      const { rows } = await this.#pool.query(
        `SELECT COUNT(*)::int AS n ${from} ${whereSql}`,
        values,
      );
      return { op, typedField: fieldName, ...(bucket ? { bucket } : {}), value: String(Number(rows[0]?.['n'] ?? 0)) };
    }

    const agg = { sum: 'SUM', min: 'MIN', max: 'MAX', avg: 'AVG' }[op];
    const valueExpr = `${agg}(tef.text_value::numeric)`;

    if (bucket !== undefined) {
      const { rows } = await this.#pool.query(
        `SELECT (e.closed_at_unix / ${width}) * ${width} AS start, ${valueExpr} AS value
         ${from} ${whereSql} AND ${numeric}
         GROUP BY start
         ORDER BY start ASC`,
        values,
      );
      return {
        op,
        typedField: fieldName,
        bucket,
        buckets: rows.map((r) => ({ start: Number(r['start']), value: String(r['value'] ?? '0') })),
      };
    }

    const { rows } = await this.#pool.query(
      `SELECT ${valueExpr} AS value ${from} ${whereSql} AND ${numeric}`,
      values,
    );
    const raw = rows[0]?.['value'];
    return { op, typedField: fieldName, ...(bucket ? { bucket } : {}), value: raw === null || raw === undefined ? '0' : String(raw) };
  }

  async getLatestEventId(): Promise<string | null> {
    const { rows } = await this.#readPool.query('SELECT MAX(id) AS id FROM events');
    const id = rows[0]?.['id'];
    return id === null || id === undefined ? null : String(id);
  }


  async #countCached(where: { clause: string; values: unknown[] }): Promise<{ total: number; isEstimate: boolean }> {
    const key = `${where.clause}\u0000${JSON.stringify(where.values)}`;
    if (this.#countCacheTtlMs > 0) {
      const cached = this.#countCache.get(key);
      if (cached && cached.expiresAt > this.#now()) return { total: cached.total, isEstimate: true };
    }
    const { rows } = await this.#readPool.query(`SELECT COUNT(*)::int AS n FROM events ${where.clause}`, where.values);
    const total = Number(rows[0]?.['n'] ?? 0);
    if (this.#countCacheTtlMs > 0) {
      this.#countCache.set(key, { total, expiresAt: this.#now() + this.#countCacheTtlMs });
    }
    return { total, isEstimate: false };
  }

  async listContracts(limit = 100): Promise<ContractSummary[]> {
    const { rows } = await this.#readPool.query(
      `SELECT contract_id,
              event_count,
              first_ledger,
              last_ledger,
              last_seen_at
       FROM contract_summaries
       WHERE contract_id NOT IN (SELECT contract_id FROM hidden_contracts)
       ORDER BY last_ledger DESC, contract_id ASC
       LIMIT $1`,
      [normaliseLimit(limit)],
    );
    return rows.map((r) => ({
      contractId: String(r['contract_id']),
      eventCount: Number(r['event_count']),
      firstLedger: Number(r['first_ledger']),
      lastLedger: Number(r['last_ledger']),
      lastSeenAt: String(r['last_seen_at']),
    }));
  }

  async listContractsPage(limit = 100, cursor?: string): Promise<ContractPage> {
    const size = normaliseLimit(limit);
    const c = cursor ? decodeContractCursor(cursor) : undefined;
    const snapshot =
      c?.snapshot ??
      Number((await this.#readPool.query('SELECT COALESCE(MAX(ledger), 0) AS m FROM events')).rows[0]?.['m'] ?? 0);
    const { rows } = await this.#readPool.query(
      `WITH snapshot AS (SELECT $1::integer AS ledger),
       affected AS (
         SELECT contract_id FROM contract_summaries
          WHERE last_ledger > (SELECT ledger FROM snapshot)
       ),
       snapshot_summaries AS (
         SELECT contract_id, event_count, first_ledger, last_ledger, last_seen_at
           FROM contract_summaries
          WHERE last_ledger <= (SELECT ledger FROM snapshot)
         UNION ALL
         SELECT e.contract_id, COUNT(*)::int, MIN(e.ledger), MAX(e.ledger), MAX(e.ledger_closed_at)
           FROM events e
           JOIN affected a ON a.contract_id = e.contract_id
          WHERE e.ledger <= (SELECT ledger FROM snapshot)
          GROUP BY e.contract_id
       )
       SELECT contract_id, event_count, first_ledger, last_ledger, last_seen_at
         FROM snapshot_summaries
        WHERE contract_id NOT IN (SELECT contract_id FROM hidden_contracts)
       ${c ? 'AND (last_ledger < $3 OR (last_ledger = $3 AND contract_id COLLATE "C" > $4))' : ''}
       ORDER BY last_ledger DESC, contract_id COLLATE "C" ASC
       LIMIT $2`,
      c ? [snapshot, size + 1, c.lastLedger, c.contractId] : [snapshot, size + 1],
    );
    const page = rows.slice(0, size).map((r) => ({
      contractId: String(r['contract_id']),
      eventCount: Number(r['event_count']),
      firstLedger: Number(r['first_ledger']),
      lastLedger: Number(r['last_ledger']),
      lastSeenAt: String(r['last_seen_at']),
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

  async getLedgerSummary(sequence: number): Promise<{ ledger: number; closedAt: string; eventCount: number } | null> {
    const { rows } = await this.#pool.query(
      `SELECT ledger, MIN(ledger_closed_at) AS closed_at, COUNT(*)::int AS event_count
       FROM events WHERE ledger = $1`,
      [sequence],
    );
    const row = rows[0];
    if (!row || Number(row['event_count']) === 0 || row['closed_at'] == null) return null;
    return { ledger: Number(row['ledger']), closedAt: String(row['closed_at']), eventCount: Number(row['event_count']) };
  }

  async summarizeAddress(address: string): Promise<AddressContractSummary[]> {
    const muxedAddress = parseMuxedAddress(address);
    const { rows } = await this.#readPool.query(
      `SELECT e.contract_id,
              COUNT(DISTINCT e.id)::int AS event_count,
              MIN(e.ledger) AS first_ledger,
              MAX(e.ledger) AS last_ledger
       FROM event_addresses a JOIN events e ON e.id = a.event_id
       WHERE a.address = $1 ${muxedAddress ? 'AND a.muxed_id = $2' : ''}
       GROUP BY e.contract_id
       ORDER BY event_count DESC, e.contract_id COLLATE "C" ASC`,
      muxedAddress ? [muxedAddress.baseAddress, muxedAddress.muxedId] : [address],
    );
    return rows.map((r) => ({
      contractId: String(r['contract_id']),
      eventCount: Number(r['event_count']),
      firstLedger: Number(r['first_ledger']),
      lastLedger: Number(r['last_ledger']),
    }));
  }

  async listTopAddresses(
    contractId: string,
    field: string,
    limit?: number,
  ): Promise<{ address: string; count: number }[]> {
    const normalizedLimit = normaliseLimit(limit ?? 50);
    const validFields = ['topic0', 'topic1', 'topic2', 'topic3', 'value'];
    if (!validFields.includes(field)) {
      throw new RangeError(
        `'field' must be one of ${validFields.join(', ')}, got "${field}".`,
      );
    }
    const { rows } = await this.#pool.query(
      `SELECT ${field} AS address, COUNT(*)::int AS count
       FROM events
       WHERE contract_id = $1 AND ${field} IS NOT NULL
       GROUP BY ${field}
       ORDER BY count DESC, address COLLATE "C" ASC
       LIMIT $2`,
      [contractId, normalizedLimit],
    );
    return rows.map((r) => ({ address: String(r['address']), count: Number(r['count']) }));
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
      throw new RangeError(`listTopics position must be an integer 0-${TOPIC_COLUMNS.length - 1}, got ${position}`);
    }
    // `column` comes from TOPIC_COLUMNS, never from the caller, so the
    // interpolated name cannot be an injection vector.
    const { rows } = await this.#readPool.query(
      `SELECT ${column} AS topic, COUNT(*)::int AS count
       FROM events
       WHERE contract_id = $1 AND ${column} IS NOT NULL
       GROUP BY ${column}
       ORDER BY count DESC, ${column} COLLATE "C" ASC
       LIMIT $2`,
      [contractId, normaliseLimit(limit)],
    );
    return rows.map((r) => ({ topic: String(r['topic']), count: Number(r['count']) }));
  }

  async countByTopic(limit = 50): Promise<TopicCount[]> {
    const { rows } = await this.#readPool.query(
      // #400: summed from the daily rollup rather than recounted from events.
      `SELECT topic, SUM(event_count)::int AS count
       FROM event_daily_counts
       WHERE topic <> ''
       GROUP BY topic
       ORDER BY count DESC, topic COLLATE "C" ASC
       LIMIT $1`,
      [normaliseLimit(limit)],
    );
    return rows.map((r) => ({ topic: String(r['topic']), count: Number(r['count']) }));
  }

  async getStats(options: StoreStatsOptions = {}): Promise<StoreStats> {
    const { rows } = await this.#readPool.query(
      `SELECT COUNT(*)::int AS event_count,
              COUNT(DISTINCT contract_id)::int AS contract_count,
              MIN(ledger) AS min_ledger,
              MAX(ledger) AS max_ledger,
              COUNT(decode_error)::int AS decode_error_count
       FROM events`,
    );
    const version = await this.#readPool.query('SELECT COALESCE(MAX(version), 0)::int AS v FROM schema_migrations');
    const size = await this.#readPool.query('SELECT pg_database_size(current_database())::text AS bytes');
    // `quarantine_events` comes from migration 27; before it runs the count reads as zero (#375).
    const quarantine = await this.#readPool
      .query('SELECT COUNT(*)::int AS n FROM quarantine_events')
      .catch(() => ({ rows: [{ n: 0 }] }));
    const row: Record<string, unknown> = rows[0] ?? {};
    const nullable = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

    return {
      eventCount: Number(row['event_count'] ?? 0),
      contractCount: Number(row['contract_count'] ?? 0),
      minLedger: nullable(row['min_ledger']),
      maxLedger: nullable(row['max_ledger']),
      schemaVersion: Number(version.rows[0]?.['v'] ?? 0),
      decodeErrorCount: Number(row['decode_error_count'] ?? 0),
      quarantineCount: Number(quarantine.rows[0]?.['n'] ?? 0),
      // The whole database, not just this schema: Postgres has no cheaper figure.
      sizeBytes: nullable(size.rows[0]?.['bytes']),
      // Postgres' WAL is cluster-wide and managed by the server, not a file beside the data.
      walSizeBytes: null,
      // #35's gzip-or-plain-text compression only applies to SQLite's raw-XDR
      // columns; `value_xdr`/`topics_xdr_json` here are always plain TEXT,
      // so there is no ratio to report.
      xdrCompressionRatio: null,
      ...(options.perContract ? await this.#perContractStats() : {}),
    };
  }

  /** #387: mirrors `SqliteEventStore`; pg_column_size measures JSONB as stored. */
  async #perContractStats(): Promise<{ perContract: ContractStorageStats[]; perContractComputedAt: string }> {
    const now = this.#now();
    if (this.#perContractCache && this.#perContractCache.expiresAt > now) return this.#perContractCache.value;
    const { rows } = await this.#pool.query(
      `SELECT contract_id, COUNT(*)::int AS event_count,
              SUM(octet_length(topics_xdr_json) + octet_length(value_xdr)
                  + pg_column_size(topics_json) + pg_column_size(value_json))::bigint AS approx_bytes
       FROM events
       GROUP BY contract_id
       ORDER BY approx_bytes DESC, contract_id COLLATE "C" ASC
       LIMIT $1`,
      [PER_CONTRACT_STATS_LIMIT],
    );
    const value = {
      perContract: rows.map((r) => ({
        contractId: String(r['contract_id']),
        eventCount: Number(r['event_count']),
        approxBytes: Number(r['approx_bytes']),
      })),
      perContractComputedAt: new Date(now).toISOString(),
    };
    this.#perContractCache = { value, expiresAt: now + PER_CONTRACT_STATS_TTL_MS };
    return value;
  }

  /** #386: plain VACUUM (ANALYZE): space becomes reusable; Postgres rarely gives it back to the OS. */
  async vacuum(): Promise<VacuumResult> {
    const size = async (): Promise<number | null> => {
      const { rows } = await this.#pool.query('SELECT pg_database_size(current_database())::text AS bytes');
      return rows[0]?.['bytes'] === undefined ? null : Number(rows[0]['bytes']);
    };
    const beforeBytes = await size();
    await this.#pool.query('VACUUM (ANALYZE) events, event_addresses, event_topics, typed_event_fields');
    this.#perContractCache = undefined;
    return { beforeBytes, afterBytes: await size() };
  }

  // ---------------------------------------------------------------------------
  // contract specs and stream state
  // ---------------------------------------------------------------------------

  /**
   * In-memory cache of `getContractSpec` lookups (#195), mirroring the SQLite
   * backend. A Postgres round trip is strictly more expensive than SQLite's,
   * so the cache matters more here, not less. Invalidated eagerly by
   * `saveContractSpec`.
   */
  #specCache = new Map<string, ContractSpecRecord | null>();

  async saveContractSpec(record: ContractSpecRecord): Promise<void> {
    this.#specCache.delete(record.contractId);
    await this.#tx(async (db) => {
      // #157: a Wasm spec joins the contract's history first; the current
      // record moves only when this Wasm is now the contract's newest.
      const isCurrent = isVersionedSpec(record) ? await saveSpecVersion(db, record) : true;
      if (isCurrent) {
        await db.query(
          `INSERT INTO contract_specs (contract_id, source, wasm_hash, entries_xdr, event_count, error, fetched_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (contract_id) DO UPDATE SET source = EXCLUDED.source,
                                                   wasm_hash = EXCLUDED.wasm_hash,
                                                   entries_xdr = EXCLUDED.entries_xdr,
                                                   event_count = EXCLUDED.event_count,
                                                   error = EXCLUDED.error,
                                                   fetched_at = EXCLUDED.fetched_at`,
          [
            record.contractId,
            record.source,
            record.wasmHash ?? null,
            JSON.stringify(record.entriesXdr),
            record.eventCount,
            record.error ?? null,
            record.fetchedAt,
          ],
        );
      }
      if (!this.#typedFieldIndex) return;

      // Backfill (#156) with each event's own version (#157).
      const timeline = await this.#specTimeline(db, record.contractId);
      await db.query(
        `DELETE FROM typed_event_fields
         WHERE event_id IN (SELECT id FROM events WHERE contract_id = $1)`,
        [record.contractId],
      );
      if (!timeline.hasDecoder()) return;
      const { rows } = await db.query('SELECT * FROM events WHERE contract_id = $1', [record.contractId]);
      for (const row of rows) {
        const event = rowToEvent(row);
        for (const field of decodeTypedFields(timeline.at(event.ledger), event)) {
          await db.query(
            `INSERT INTO typed_event_fields (event_id, field_name, field_type, text_value, numeric_value, decimal_value)
             VALUES ($1, $2, $3, $4, $5, $6::NUMERIC) ON CONFLICT DO NOTHING`,
            [event.id, field.name, field.type, field.textValue, field.numericValue, field.decimalValue],
          );
        }
      }
    });
  }

  async getContractSpec(contractId: string): Promise<ContractSpecRecord | null> {
    if (this.#specCache.has(contractId)) {
      return this.#specCache.get(contractId) ?? null;
    }
    const { rows } = await this.#readPool.query('SELECT * FROM contract_specs WHERE contract_id = $1', [contractId]);
    const row = rows[0];
    const result = row ? { ...specSummary(row), entriesXdr: JSON.parse(String(row['entries_xdr'])) as string[] } : null;
    this.#specCache.set(contractId, result);
    return result;
  }

  async listContractSpecVersions(contractId: string): Promise<ContractSpecVersion[]> {
    return readSpecVersions(this.#pool, contractId);
  }

  async listContractSpecs(): Promise<Omit<ContractSpecRecord, 'entriesXdr'>[]> {
    const { rows } = await this.#readPool.query(
      `SELECT contract_id, source, wasm_hash, event_count, error, fetched_at
       FROM contract_specs ORDER BY contract_id COLLATE "C"`,
    );
    return rows.map(specSummary);
  }

  /** Short, shareable id: 6 base64url chars. Retries on collision. */
  async #newQueryId(): Promise<string> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = randomBytes(4).toString('base64url');
      const { rows } = await this.#pool.query('SELECT 1 FROM saved_queries WHERE id = $1', [id]);
      if ((rows as unknown[]).length === 0) return id;
    }
    throw new Error('saved_queries: could not allocate a short id after 8 attempts');
  }

  async saveQuery(query: EventQuery): Promise<string> {
    const id = await this.#newQueryId();
    await this.#tx(async (db) => {
      await db.query(
        `INSERT INTO saved_queries (id, query_json, created_at) VALUES ($1, $2, $3)`,
        [id, JSON.stringify(query), new Date().toISOString()],
      );
    });
    return id;
  }

  async getQuery(id: string): Promise<SavedQuery | null> {
    const { rows } = await this.#pool.query(
      'SELECT id, query_json, created_at FROM saved_queries WHERE id = $1',
      [id],
    );
    const row = rows[0];
    return row
      ? {
          id: String(row.id),
          query: JSON.parse(String(row['query_json'])) as EventQuery,
          createdAt: String(row.created_at),
        }
      : null;
  }

  async listQueries(): Promise<SavedQuery[]> {
    const { rows } = await this.#pool.query(
      'SELECT id, query_json, created_at FROM saved_queries ORDER BY created_at DESC',
    );
    return rows.map((row) => ({
      id: String(row.id),
      query: JSON.parse(String(row['query_json'])) as EventQuery,
      createdAt: String(row.created_at),
    }));
  }

  async saveTransaction(record: TransactionRecord): Promise<void> {
    await this.#pool.query(
      `INSERT INTO transactions (tx_hash, ledger, fee_charged, resource_fee, instructions, disk_read_bytes, write_bytes, result_meta_xdr, captured_at, decode_error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (tx_hash) DO UPDATE SET ledger = EXCLUDED.ledger,
                                            fee_charged = EXCLUDED.fee_charged,
                                            resource_fee = EXCLUDED.resource_fee,
                                            instructions = EXCLUDED.instructions,
                                            disk_read_bytes = EXCLUDED.disk_read_bytes,
                                            write_bytes = EXCLUDED.write_bytes,
                                            result_meta_xdr = EXCLUDED.result_meta_xdr,
                                            captured_at = EXCLUDED.captured_at,
                                            decode_error = EXCLUDED.decode_error`,
      [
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
      ],
    );
  }

  async getTransaction(txHash: string): Promise<TransactionRecord | null> {
    const { rows } = await this.#pool.query('SELECT * FROM transactions WHERE tx_hash = $1', [txHash]);
    return rows[0] ? transactionOf(rows[0]) : null;
  }

  async saveStreamState(state: StreamState): Promise<void> {
    await this.#pool.query(
      `INSERT INTO stream_state (key, cursor, ledger, updated_at, latest_ledger, latest_ledger_seen_at, failed_at, last_error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (key) DO UPDATE SET cursor = EXCLUDED.cursor,
                                       ledger = EXCLUDED.ledger,
                                       updated_at = EXCLUDED.updated_at,
                                       latest_ledger = EXCLUDED.latest_ledger,
                                       latest_ledger_seen_at = EXCLUDED.latest_ledger_seen_at,
                                       failed_at = EXCLUDED.failed_at,
                                       last_error = EXCLUDED.last_error`,
      [
        state.key,
        state.cursor,
        state.ledger,
        state.updatedAt,
        state.latestLedger ?? null,
        state.latestLedgerSeenAt ?? null,
        state.failedAt ?? null,
        state.failedAt !== undefined ? state.lastError ?? null : null,
      ],
    );
  }

  async recordIngestGap(gap: IngestGapRecord): Promise<void> {
    await this.#pool.query(
      `INSERT INTO ingest_gaps (stream_key, contract_id, from_ledger, to_ledger, detected_at, backfilled)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (stream_key, from_ledger) DO UPDATE SET to_ledger = EXCLUDED.to_ledger,
                                                          backfilled = EXCLUDED.backfilled`,
      [gap.streamKey, gap.contractId, gap.fromLedger, gap.toLedger, gap.detectedAt, gap.backfilled],
    );
  }

  async listIngestGaps(): Promise<IngestGapRecord[]> {
    const { rows } = await this.#pool.query('SELECT * FROM ingest_gaps ORDER BY stream_key COLLATE "C", from_ledger');
    return rows.map((row: Record<string, unknown>) => ({
      streamKey: String(row['stream_key']),
      contractId: String(row['contract_id']),
      fromLedger: Number(row['from_ledger']),
      toLedger: Number(row['to_ledger']),
      detectedAt: String(row['detected_at']),
      backfilled: row['backfilled'] === true,
    }));
  }

  async loadStreamState(key: string): Promise<StreamState | null> {
    const { rows } = await this.#readPool.query('SELECT * FROM stream_state WHERE key = $1', [key]);
    return rows[0] ? streamState(rows[0]) : null;
  }

  async listStreamStates(): Promise<StreamState[]> {
    const { rows } = await this.#readPool.query('SELECT * FROM stream_state ORDER BY key COLLATE "C"');
    return rows.map(streamState);
  }

  /**
   * Take a session-level Postgres advisory lock for `key` (a shard or stream
   * name), so only one indexer writes it at a time (#366).
   *
   * The lock is held on a dedicated pooled connection, not on a transaction:
   * it lives until the returned release function runs or the connection dies.
   * That is what makes failover work — a standby calling this blocks inside
   * `pg_advisory_lock` until the active indexer's process exits and Postgres
   * drops its session, then wakes up and resumes from the persisted cursor.
   *
   * Rejects if the connection is lost while waiting, so the caller can retry.
   */
  async acquireAdvisoryLock(key: string): Promise<() => Promise<void>> {
    const lockKey = advisoryLockKey(key);
    const client = await this.#pool.connect();
    let released = false;

    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [lockKey]);
      } finally {
        client.release();
      }
    };

    try {
      if (this.#advisoryLockTimeoutMs !== undefined) {
        const timeout = Math.max(0, Math.trunc(this.#advisoryLockTimeoutMs));
        const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [lockKey]);
        if (rows[0]?.['locked'] !== true) {
          const deadline = Date.now() + timeout;
          let locked = false;
          while (!locked) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
              throw new Error(`timed out after ${timeout}ms waiting for advisory lock "${key}"`);
            }
            await new Promise((resolve) => setTimeout(resolve, Math.min(100, remaining)));
            const attempt = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [lockKey]);
            locked = attempt.rows[0]?.['locked'] === true;
          }
        }
      } else {
        await client.query('SELECT pg_advisory_lock($1)', [lockKey]);
      }
    } catch (error) {
      // The connection may be unusable; drop it rather than returning it to the pool.
      client.release(error instanceof Error ? error : true);
      throw error;
    }

    this.#log.info('advisory_lock_acquired', `acquired advisory lock for "${key}"`, { key });
    return release;
  }

  async verifyCursors(): Promise<CursorCheck[]> {
    const states = await this.listStreamStates();
    const { rows } = await this.#pool.query('SELECT MAX(ledger) AS max_ledger FROM events');
    const maxLedger = rows[0]?.['max_ledger'] === null || rows[0]?.['max_ledger'] === undefined
      ? null
      : Number(rows[0]['max_ledger']);
    return states
      .filter((s) => s.cursor !== '')
      .map((s) => ({
        key: s.key,
        cursorLedger: s.ledger,
        maxStoredLedger: maxLedger,
        aheadOfStorage: maxLedger !== null ? s.ledger > maxLedger : s.ledger > 0,
      }));
  }

  // ---------------------------------------------------------------------------
  // health and maintenance
  // ---------------------------------------------------------------------------

  /** Read-only, safe on every `/health` request. */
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
   * Proves the database accepts writes by writing a temporary table inside a
   * transaction that is always rolled back — a read-only replica or a revoked
   * privilege fails here rather than in the indexer.
   */
  async writeProbe(): Promise<{ ok: boolean; detail: string }> {
    try {
      const client = await this.#pool.connect();
      try {
        await client.query('BEGIN');
        try {
          await client.query('CREATE TEMP TABLE _lens_write_probe (id INTEGER PRIMARY KEY)');
          await client.query('INSERT INTO _lens_write_probe (id) VALUES (1)');
        } finally {
          await client.query('ROLLBACK');
        }
      } finally {
        client.release();
      }
      const health = await this.healthCheck();
      return { ok: health.ok, detail: `writable, ${health.detail}` };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  async deleteEvents(ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    return this.#tx(async (db) => {
      const { rows: affected } = await db.query(
        'SELECT DISTINCT contract_id FROM events WHERE id = ANY($1::text[])',
        [ids],
      );
      const result = await db.query('DELETE FROM events WHERE id = ANY($1::text[])', [ids]);
      await this.#refreshContractSummaries(
        db,
        affected.map((row) => String(row['contract_id'])),
      );
      return result.rowCount ?? 0;
    });
  }

  async pruneBefore(ledger: number): Promise<number> {
    return this.prune({ beforeLedger: ledger });
  }

  async prune(filter: PruneFilter, _options: PruneOptions = {}): Promise<number> {
    const resolved = resolvePruneFilter(filter, this.#now());
    const conditions: string[] = [];
    const values: unknown[] = [];
    const placeholder = (value: unknown): string => {
      values.push(value);
      return '$' + String(values.length);
    };
    if (resolved.contractId !== undefined) {
      conditions.push(`contract_id = ${placeholder(resolved.contractId)}`);
    }
    if (resolved.beforeLedger !== undefined) {
      conditions.push(`ledger < ${placeholder(resolved.beforeLedger)}::BIGINT`);
    }
    if (resolved.beforeClosedAtUnix !== undefined) {
      conditions.push(`closed_at_unix < ${placeholder(resolved.beforeClosedAtUnix)}`);
    }

    // No VACUUM: autovacuum reclaims the space. event_addresses and
    // event_topics rows go with their events via ON DELETE CASCADE.
    return this.#tx(async (db) => {
      const where = conditions.join(' AND ');
      const { rows: affected } = await db.query(`SELECT DISTINCT contract_id FROM events WHERE ${where}`, values);
      const result = await db.query(`DELETE FROM events WHERE ${where}`, values);
      await this.#refreshContractSummaries(
        db,
        affected.map((row) => String(row['contract_id'])),
      );
      // Those rows are gone, but a cached COUNT(*) would still report them.
      this.#countCache.clear();
      return result.rowCount ?? 0;
    });
  }

  /**
   * Prune the oldest ledgers in chunks until `sizeBytes + walSizeBytes` fits
   * under `targetBytes` (default: the store's `maxSizeBytes`), then checkpoint.
   * A no-op when no size target is given or configured.
   */
  async pruneToSize(
    targetBytes: number | undefined = this.#maxSizeBytes,
    chunkLedgers = 1000,
  ): Promise<PruneToSizeResult> {
    const sizeNow = async (): Promise<number> => {
      const stats = await this.getStats();
      return (stats.sizeBytes ?? 0) + (stats.walSizeBytes ?? 0);
    };
    if (targetBytes === undefined) {
      const size = await sizeNow();
      return { rowsRemoved: 0, ledgersRemoved: 0, highestPrunedLedger: null, sizeBytesAfter: size, withinTarget: true };
    }
    const chunk = Math.max(1, chunkLedgers);
    let rowsRemoved = 0;
    let ledgersRemoved = 0;
    let highestPrunedLedger: number | null = null;
    for (;;) {
      const size = await sizeNow();
      if (size <= targetBytes) break;
      const { rows } = await this.#pool.query('SELECT MIN(ledger) AS ledger FROM events');
      const oldest = rows[0]?.['ledger'];
      if (oldest === null || oldest === undefined) break;
      const cutoff = Number(oldest) + chunk;
      // Whole ledgers only: a half-pruned ledger would leave a gap mid-history.
      const row = await this.#tx(async (db) => {
        const stats = await db.query(
          'SELECT COUNT(*)::int AS n, COUNT(DISTINCT ledger)::int AS l, MAX(ledger) AS top FROM events WHERE ledger < $1',
          [cutoff],
        );
        const affected = await db.query('SELECT DISTINCT contract_id FROM events WHERE ledger < $1', [cutoff]);
        if (Number(stats.rows[0]?.['n'] ?? 0) === 0) return stats.rows[0] ?? {};
        await db.query('DELETE FROM events WHERE ledger < $1', [cutoff]);
        await this.#refreshContractSummaries(
          db,
          affected.rows.map((item) => String(item['contract_id'])),
        );
        return stats.rows[0] ?? {};
      });
      const deleted = Number(row['n'] ?? 0);
      if (deleted === 0) break;
      rowsRemoved += deleted;
      ledgersRemoved += Number(row['l'] ?? 0);
      highestPrunedLedger = row['top'] === null || row['top'] === undefined ? highestPrunedLedger : Number(row['top']);
      this.#log.info(
        'prune_by_size',
        `pruned ${deleted} event(s) below ledger ${cutoff} to fit ${targetBytes} bytes`,
        { removed: deleted, ledger: cutoff, sizeBytes: size, maxSizeBytes: targetBytes },
      );
    }
    if (rowsRemoved > 0) await this.checkpoint();
    const sizeBytesAfter = await sizeNow();
    return { rowsRemoved, ledgersRemoved, highestPrunedLedger, sizeBytesAfter, withinTarget: sizeBytesAfter <= targetBytes };
  }

  async redecode(all = false): Promise<number> {
    const rows = await this.#rawRows(all ? '' : 'WHERE decode_error IS NOT NULL');
    if (rows.length === 0) return 0;

    await this.#tx(async (db) => {
      for (const row of rows) await this.#rewrite(db, row);
    });
    return rows.length;
  }

  /**
   * Replace `topics_json`/`value_json` with `COLD_MARKER` for every row whose
   * `closed_at_unix` is older than `olderThanDays` (#413/#188). Raw XDR is
   * untouched, so `rowToEvent` can re-decode it on read.
   * @returns the number of rows marked cold.
   */
  async dropDecodedBefore(olderThanDays: number): Promise<number> {
    const cutoffUnix = Math.floor(this.#now() / 1000) - olderThanDays * 86400;
    const marker = JSON.stringify(COLD_MARKER);
    const result = await this.#pool.query(
      `UPDATE events SET topics_json = $1::jsonb, value_json = $1::jsonb
       WHERE closed_at_unix < $2 AND topics_json != $1::jsonb AND value_json != $1::jsonb`,
      [marker, cutoffUnix],
    );
    return result.rowCount ?? 0;
  }

  async repairRow(id: string): Promise<void> {
    const rows = await this.#rawRows('WHERE id = $1', [id]);
    if (rows.length === 0) return;
    await this.#tx((db) => this.#rewrite(db, rows[0]!));
  }

  async repairContractSummary(contractId: string): Promise<void> {
    await this.#tx((db) => this.#refreshContractSummaries(db, [contractId]));
  }

  async repairAllContractSummaries(): Promise<string[]> {
    const problems = await this.#contractSummaryProblems();
    const ids = problems.map((p) => p.id);
    if (ids.length === 0) return [];
    await this.#tx((db) => this.#refreshContractSummaries(db, ids));
    return ids;
  }

  async #refreshContractSummaries(db: PgQueryable, contractIds: string[]): Promise<void> {
    if (contractIds.length === 0) return;
    await db.query('DELETE FROM contract_summaries WHERE contract_id = ANY($1::text[])', [contractIds]);
    await db.query(
      `INSERT INTO contract_summaries (contract_id, event_count, first_ledger, last_ledger, last_seen_at)
       SELECT contract_id, COUNT(*)::int, MIN(ledger), MAX(ledger), MAX(ledger_closed_at)
         FROM events
        WHERE contract_id = ANY($1::text[])
        GROUP BY contract_id`,
      [contractIds],
    );
  }

  async #rawRows(whereClause: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
    const { rows } = await this.#readPool.query(
      `SELECT id, contract_id, type, ledger, ledger_closed_at, tx_hash,
              transaction_index, operation_index, in_successful_call,
              topics_xdr_json, value_xdr, indexed_at
       FROM events
       ${whereClause}`,
      params,
    );
    return rows;
  }

  /** Re-decode one row from its raw XDR and rewrite its derived columns and address index. */
  async #rewrite(db: PgQueryable, row: Record<string, unknown>): Promise<void> {
    const raw: RawEventInput = {
      id: String(row['id']),
      contractId: String(row['contract_id']),
      type: row['type'] as 'contract' | 'system',
      ledger: Number(row['ledger']),
      ledgerClosedAt: String(row['ledger_closed_at']),
      txHash: String(row['tx_hash']),
      transactionIndex: Number(row['transaction_index']),
      operationIndex: Number(row['operation_index']),
      inSuccessfulContractCall: row['in_successful_call'] === true,
      topic: JSON.parse(String(row['topics_xdr_json'])) as string[],
      value: String(row['value_xdr']),
    };
    // indexedAt is left as stored: it records first ingestion, not repair.
    const event = decodeEvent(raw, new Date(String(row['indexed_at'])));
    await db.query(
      `UPDATE events SET
         topics_json = $1::jsonb, topics_xdr_json = $2, topic_count = $3,
         topic0 = $4, topic1 = $5, topic2 = $6, topic3 = $7,
         topic0_type = $8, topic1_type = $9, topic2_type = $10, topic3_type = $11,
         value_type = $12, value_json = $13::jsonb, value_xdr = $14, decode_error = $15
       WHERE id = $16`,
      [
        JSON.stringify(event.topics),
        JSON.stringify(event.topicsXdr),
        event.topics.length,
        topicKey(event.topics[0]),
        topicKey(event.topics[1]),
        topicKey(event.topics[2]),
        topicKey(event.topics[3]),
        topicType(event.topics[0]),
        topicType(event.topics[1]),
        topicType(event.topics[2]),
        topicType(event.topics[3]),
        event.value.type,
        JSON.stringify(event.value),
        event.valueXdr,
        event.decodeError ?? null,
        raw.id,
      ],
    );
    await db.query('DELETE FROM event_addresses WHERE event_id = $1', [raw.id]);
    await db.query('DELETE FROM event_topics WHERE event_id = $1', [raw.id]);
    await this.#insertAddresses(db, raw.id, event);
  }

  async checkIntegrity(): Promise<IntegrityProblem[]> {
    const { rows } = await this.#readPool.query(
      `SELECT id, topics_json, topics_xdr_json, value_json, topic_count,
              topic0, topic1, topic2, topic3
       FROM events`,
    );

    const results: IntegrityProblem[] = [];
    for (const row of rows) {
      // A cold row (#413/#188) deliberately holds the marker instead of a
      // decoded shape; see the matching skip in the SQLite store.
      if (row['topics_json'] === COLD_MARKER || row['value_json'] === COLD_MARKER) continue;
      const problems: string[] = [];
      // JSONB guarantees the columns parse; what is left to check is their shape.
      const topics = parseJson(row['topics_json']) as DecodedValue[] | undefined;
      if (!Array.isArray(topics)) problems.push('topics_json is not a JSON array');
      try {
        JSON.parse(String(row['topics_xdr_json']));
      } catch {
        problems.push('topics_xdr_json is not valid JSON');
      }
      if (parseJson(row['value_json']) === undefined) problems.push('value_json is not valid JSON');

      if (Array.isArray(topics)) {
        const count = Number(row['topic_count']);
        if (topics.length !== count) {
          problems.push(`topic_count (${count}) does not match topics_json length (${topics.length})`);
        }
        [0, 1, 2, 3].forEach((i) => {
          const expected = topicKey(topics[i]);
          const actual = (row[`topic${i}`] as string | null) ?? null;
          if (expected !== actual) problems.push(`topic${i} is "${actual}", expected "${expected}" from topics_json`);
        });
      }
      if (problems.length > 0) results.push({ kind: 'event', id: String(row['id']), problems });
    }
    results.push(...(await this.#contractSummaryProblems()));
    results.push(...(await this.#batchProblems()));
    return results;
  }

  /** #395: mirrors `SqliteEventStore`: recompute each batch checksum; skip pruned batches. */
  async #batchProblems(): Promise<IntegrityProblem[]> {
    const { rows: batches } = await this.#pool.query(
      'SELECT id, event_ids_json, checksum FROM insert_batches ORDER BY id',
    );
    const problems: IntegrityProblem[] = [];
    for (const batch of batches) {
      const id = String(batch['id']);
      let ids: string[];
      try {
        ids = JSON.parse(String(batch['event_ids_json'])) as string[];
      } catch {
        problems.push({ kind: 'batch', id, problems: ['event_ids_json is not valid JSON'] });
        continue;
      }
      const { rows } = await this.#pool.query(
        'SELECT id, topics_xdr_json, value_xdr FROM events WHERE id = ANY($1::text[])',
        [ids],
      );
      if (rows.length < ids.length) continue;
      let actual: string;
      try {
        // Raw XDR only: a broken decoded column is an event problem, not a checksum one.
        actual = batchChecksum(
          rows.map((row) => ({
            id: String(row['id']),
            topicsXdr: JSON.parse(String(row['topics_xdr_json'])) as string[],
            valueXdr: String(row['value_xdr']),
          })),
        );
      } catch {
        actual = 'unreadable';
      }
      const stored = String(batch['checksum']);
      if (actual !== stored) {
        problems.push({
          kind: 'batch',
          id,
          problems: [
            `checksum mismatch over the raw XDR of ${ids.length} event(s) (${ids[0]} .. ${ids.at(-1)}): ` +
              `stored ${stored.slice(0, 12)}, recomputed ${actual.slice(0, 12)}`,
          ],
        });
      }
    }
    return problems;
  }

  async #contractSummaryProblems(): Promise<
    { kind: 'contract_summary'; id: string; problems: string[] }[]
  > {
    const [actualResult, summaryResult] = await Promise.all([
      this.#readPool.query(
        `SELECT contract_id, COUNT(*)::int AS event_count, MIN(ledger) AS first_ledger,
                MAX(ledger) AS last_ledger, MAX(ledger_closed_at) AS last_seen_at
         FROM events
         GROUP BY contract_id`,
      ),
      this.#readPool.query(
        'SELECT contract_id, event_count, first_ledger, last_ledger, last_seen_at FROM contract_summaries',
      ),
    ]);
    type SummaryRow = {
      contract_id: string;
      event_count: number;
      first_ledger: number;
      last_ledger: number;
      last_seen_at: string;
    };
    const actualById = new Map<string, SummaryRow>(
      actualResult.rows.map((row): [string, SummaryRow] => [
        String(row['contract_id']),
        {
          contract_id: String(row['contract_id']),
          event_count: Number(row['event_count']),
          first_ledger: Number(row['first_ledger']),
          last_ledger: Number(row['last_ledger']),
          last_seen_at: String(row['last_seen_at']),
        },
      ]),
    );
    const storedById = new Map<string, SummaryRow>(
      summaryResult.rows.map((row): [string, SummaryRow] => [
        String(row['contract_id']),
        {
          contract_id: String(row['contract_id']),
          event_count: Number(row['event_count']),
          first_ledger: Number(row['first_ledger']),
          last_ledger: Number(row['last_ledger']),
          last_seen_at: String(row['last_seen_at']),
        },
      ]),
    );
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

  async saveTransactionSources(sources: TransactionSource[]): Promise<number> {
    assertTransactionSources(sources);
    if (sources.length === 0) return 0;
    const result = await this.#pool.query(
      `INSERT INTO transaction_sources (tx_hash, source_account, ledger)
       SELECT * FROM unnest($1::text[], $2::text[], $3::bigint[])
       ON CONFLICT (tx_hash) DO NOTHING`,
      [sources.map((s) => s.txHash), sources.map((s) => s.sourceAccount), sources.map((s) => s.ledger)],
    );
    return result.rowCount ?? 0;
  }

  async getTransactionSources(txHashes: string[]): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    if (txHashes.length === 0) return found;
    const { rows } = await this.#pool.query(
      'SELECT tx_hash, source_account FROM transaction_sources WHERE tx_hash = ANY($1::text[])',
      [[...new Set(txHashes)]],
    );
    for (const row of rows as { tx_hash: string; source_account: string }[]) found.set(row.tx_hash, row.source_account);
    return found;
  }

  /**
   * Rebuilds the trigram indexes that back `search`. Unlike SQLite's separate
   * FTS table these are ordinary indexes kept in sync by Postgres itself, so
   * this is only for recovery; it is a no-op when the optional migration was skipped.
   */
  async rebuildSearchIndex(): Promise<void> {
    const { rows } = await this.#readPool.query(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = current_schema() AND indexname IN ('idx_events_topics_trgm', 'idx_events_value_trgm')`,
    );
    for (const row of rows) await this.#pool.query(`REINDEX INDEX "${String(row['indexname'])}"`);
  }

  /** No-op: there is no per-database WAL file to checkpoint; the server manages it. */
  async checkpoint(): Promise<void> {}

  // ---------------------------------------------------------------------------
  // snapshots
  // ---------------------------------------------------------------------------

  async exportSnapshot(destPath: string, filter?: EventQuery): Promise<number> {
    const BATCH = 1000;
    const client = await this.#pool.connect();
    const out = createWriteStream(destPath, { encoding: 'utf8' });
    let written = 0;
    try {
      // REPEATABLE READ gives one point-in-time view across every batch, even
      // while the indexer keeps writing — the Postgres counterpart of VACUUM INTO.
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      // #155: a subset export reuses the queryEvents WHERE builder; the
      // keyset `id >` bound and the batch LIMIT take the trailing params, so
      // filter placeholders keep $1..$k.
      const where = filter ? buildWhere({ ...filter, includeHidden: true }) : { clause: '', values: [] as unknown[] };
      const conditions = where.clause ? `${where.clause.slice('WHERE '.length)} AND ` : '';
      const afterParam = where.values.length + 1;
      const sql =
        `SELECT * FROM events WHERE ${conditions}id > $${afterParam} ` +
        `ORDER BY id ASC LIMIT $${afterParam + 1}`;
      let after = '';
      for (;;) {
        const { rows } = await client.query(sql, [...where.values, after, BATCH]);
        if (rows.length === 0) break;
        for (const row of rows) {
          if (!out.write(`${JSON.stringify(rowToEvent(row))}\n`)) await once(out, 'drain');
          written++;
        }
        after = String(rows.at(-1)!['id']);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
      await new Promise<void>((resolve, reject) => {
        out.end((error: unknown) => (error ? reject(error) : resolve()));
      });
    }
    return written;
  }

  async importSnapshot(srcPath: string): Promise<number> {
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

  streamEvents(query?: EventQuery): AsyncIterable<LensEvent> {
    return streamEventsViaPaging((q) => this.queryEvents(q), query);
  }

  async close(): Promise<void> {
    if (this.#ownsPool) await this.#pool.end();
    if (this.#ownsReadPool) await this.#readPool.end();
  }
}

// ---------------------------------------------------------------------------
// row mapping
// ---------------------------------------------------------------------------

const INSERT_EVENT = `
  INSERT INTO events (
    id, contract_id, type, ledger, ledger_closed_at, closed_at_unix,
    tx_hash, transaction_index, operation_index, in_successful_call,
    topics_json, topics_xdr_json, topic_count, topic0, topic1, topic2, topic3,
    topic0_type, topic1_type, topic2_type, topic3_type,
    value_type, value_json, value_xdr, decode_error, indexed_at, written_by_version
  ) VALUES (
    $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
    $11::jsonb, $12, $13, $14, $15, $16, $17,
    $18, $19, $20, $21,
    $22, $23::jsonb, $24, $25, $26, $27
  )
  ON CONFLICT (id) DO NOTHING
`;

const INSERT_EVENT_COLUMNS = `
    id, contract_id, type, ledger, ledger_closed_at, closed_at_unix,
    tx_hash, transaction_index, operation_index, in_successful_call,
    topics_json, topics_xdr_json, topic_count, topic0, topic1, topic2, topic3,
    topic0_type, topic1_type, topic2_type, topic3_type,
    value_type, value_json, value_xdr, decode_error, indexed_at
`;
const PARAMS_PER_EVENT = 26;
/** Params at these 1-based positions (within one event's 26) need a `::jsonb` cast — same two columns as `INSERT_EVENT`. */
const JSONB_PARAM_OFFSETS = [11, 23];

/**
 * Build a single multi-row `INSERT ... VALUES (...), (...), ... ON CONFLICT
 * DO NOTHING RETURNING id` statement for a whole batch (#402).
 *
 * Plain `COPY FROM STDIN` was considered first, but it can't express
 * `ON CONFLICT DO NOTHING` — Module 1's at-least-once delivery relies on that
 * for idempotent replay — and doing it safely needs either a throwaway TEMP
 * staging table per batch or the `pg-copy-streams` package, neither of which
 * this package currently depends on. A multi-row `VALUES` insert gets the
 * same result COPY targets here — one round trip for the whole batch instead
 * of one per row — without either, and keeps the conflict handling this
 * store already relies on.
 */
function buildBulkInsert(count: number): string {
  const rows: string[] = [];
  for (let r = 0; r < count; r++) {
    const base = r * PARAMS_PER_EVENT;
    const placeholders: string[] = [];
    for (let i = 1; i <= PARAMS_PER_EVENT; i++) {
      const cast = JSONB_PARAM_OFFSETS.includes(i) ? '::jsonb' : '';
      placeholders.push(`$${base + i}${cast}`);
    }
    rows.push(`(${placeholders.join(', ')})`);
  }
  return `
    INSERT INTO events (${INSERT_EVENT_COLUMNS})
    VALUES ${rows.join(',\n    ')}
    ON CONFLICT (id) DO NOTHING
    RETURNING id
  `;
}

function insertParams(e: LensEvent): unknown[] {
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
    e.inSuccessfulContractCall,
    JSON.stringify(e.topics),
    JSON.stringify(e.topicsXdr),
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
    e.valueXdr,
    e.decodeError ?? null,
    e.indexedAt,
    LENS_VERSION,
  ];
}

/** `pg` parses JSONB itself; accept a string too, for a pool configured not to. */
function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

/**
 * Tiny read-through cache for cold rows' re-decoded form (#413/#188), keyed
 * by event id. Module-level rather than per-store: `rowToEvent` is a plain
 * function called from several methods, and the cache only ever holds a
 * convenience copy of data the raw XDR columns can always reproduce.
 */
const coldDecodeCache = new Map<string, { topics: DecodedValue[]; value: DecodedValue }>();
const COLD_CACHE_MAX = 500;

function rowToEvent(row: Record<string, unknown>): LensEvent {
  const topicsXdr = JSON.parse(String(row['topics_xdr_json'])) as string[];
  const valueXdr = String(row['value_xdr']);
  const id = String(row['id']);
  let topics: DecodedValue[];
  let value: DecodedValue;
  if (row['topics_json'] === COLD_MARKER || row['value_json'] === COLD_MARKER) {
    const cached = coldDecodeCache.get(id);
    if (cached) {
      ({ topics, value } = cached);
    } else {
      topics = topicsXdr.map((t) => decodeScVal(t));
      value = decodeScVal(valueXdr);
      if (coldDecodeCache.size >= COLD_CACHE_MAX) {
        const oldest = coldDecodeCache.keys().next().value;
        if (oldest !== undefined) coldDecodeCache.delete(oldest);
      }
      coldDecodeCache.set(id, { topics, value });
    }
  } else {
    topics = parseJson(row['topics_json']) as DecodedValue[];
    value = parseJson(row['value_json']) as DecodedValue;
  }
  return {
    id,
    contractId: String(row['contract_id']),
    type: row['type'] as 'contract' | 'system',
    ledger: Number(row['ledger']),
    ledgerClosedAt: String(row['ledger_closed_at']),
    txHash: String(row['tx_hash']),
    transactionIndex: Number(row['transaction_index']),
    operationIndex: Number(row['operation_index']),
    inSuccessfulContractCall: row['in_successful_call'] === true,
    topics,
    topicsXdr,
    value,
    valueXdr,
    decodeError: (row['decode_error'] as string | null) ?? undefined,
    indexedAt: String(row['indexed_at']),
    writtenByVersion: (row['written_by_version'] as string | null) ?? undefined,
  };
}

/**
 * Store a Wasm's spec by hash and place it in the contract's history (see
 * `EventStore.saveContractSpec` for where a new version starts). Runs inside
 * the caller's transaction. Resolves to whether this Wasm is now the
 * contract's newest version.
 */
async function saveSpecVersion(db: PgQueryable, record: ContractSpecRecord & { wasmHash: string }): Promise<boolean> {
  await db.query(
    `INSERT INTO wasm_specs (wasm_hash, entries_xdr, event_count, fetched_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (wasm_hash) DO UPDATE SET entries_xdr = EXCLUDED.entries_xdr,
                                           event_count = EXCLUDED.event_count`,
    [record.wasmHash, JSON.stringify(record.entriesXdr), record.eventCount, record.fetchedAt],
  );
  // Two saves for one contract at once would both read the same history and
  // could each add a version; a transaction-scoped lock per contract makes
  // them queue.
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`contract_spec_versions:${record.contractId}`]);

  const versions = await storedSpecVersions(db, record.contractId);
  const plan = planSpecVersion(versions, record.wasmHash, record.fromLedger);
  if (plan !== 'unchanged') {
    const fromLedger =
      plan === 'upgrade'
        ? upgradeStartLedger(
            versions,
            await upgradeEventLedger(db, record.contractId, record.wasmHash),
            await lastEventLedger(db, record.contractId),
          )
        : plan;
    await db.query(
      `INSERT INTO contract_spec_versions (contract_id, from_ledger, wasm_hash) VALUES ($1, $2, $3)
       ON CONFLICT (contract_id, from_ledger) DO UPDATE SET wasm_hash = EXCLUDED.wasm_hash`,
      [record.contractId, fromLedger, record.wasmHash],
    );
    for (const redundant of redundantSpecVersions(await storedSpecVersions(db, record.contractId))) {
      await db.query('DELETE FROM contract_spec_versions WHERE contract_id = $1 AND from_ledger = $2', [
        record.contractId,
        redundant,
      ]);
    }
  }
  return (await storedSpecVersions(db, record.contractId)).at(-1)?.wasmHash === record.wasmHash;
}

async function storedSpecVersions(db: PgQueryable, contractId: string): Promise<StoredSpecVersion[]> {
  const { rows } = await db.query(
    'SELECT from_ledger, wasm_hash FROM contract_spec_versions WHERE contract_id = $1 ORDER BY from_ledger',
    [contractId],
  );
  return rows.map((row) => ({ fromLedger: Number(row['from_ledger']), wasmHash: String(row['wasm_hash']) }));
}

/** The ledger of a stored `executable_update` event that switched the contract to `wasmHash`. */
async function upgradeEventLedger(db: PgQueryable, contractId: string, wasmHash: string): Promise<number | null> {
  const { rows } = await db.query(
    `SELECT * FROM events
     WHERE contract_id = $1 AND type = 'system' AND topic0 = 'executable_update'
     ORDER BY id DESC`,
    [contractId],
  );
  for (const row of rows) {
    const event = rowToEvent(row);
    if (executableUpdateWasmHash(event) === wasmHash) return event.ledger;
  }
  return null;
}

async function lastEventLedger(db: PgQueryable, contractId: string): Promise<number | null> {
  const { rows } = await db.query('SELECT last_ledger FROM contract_summaries WHERE contract_id = $1', [contractId]);
  return rows[0] ? Number(rows[0]['last_ledger']) : null;
}

async function readSpecVersions(db: PgQueryable, contractId: string): Promise<ContractSpecVersion[]> {
  const { rows } = await db.query(
    `SELECT v.contract_id, v.from_ledger, v.wasm_hash, w.entries_xdr, w.event_count, w.fetched_at
     FROM contract_spec_versions v
     JOIN wasm_specs w ON w.wasm_hash = v.wasm_hash
     WHERE v.contract_id = $1
     ORDER BY v.from_ledger`,
    [contractId],
  );
  return rows.map((row) =>
    specVersionFromRow({
      contract_id: row['contract_id'],
      from_ledger: row['from_ledger'],
      wasm_hash: row['wasm_hash'],
      entries_xdr: row['entries_xdr'],
      event_count: row['event_count'],
      fetched_at: row['fetched_at'],
    }),
  );
}

function specSummary(row: Record<string, unknown>): Omit<ContractSpecRecord, 'entriesXdr'> {
  const wasmHash = row['wasm_hash'] as string | null;
  const error = row['error'] as string | null;
  return {
    contractId: String(row['contract_id']),
    source: row['source'] as ContractSpecRecord['source'],
    ...(wasmHash !== null && wasmHash !== undefined ? { wasmHash } : {}),
    eventCount: Number(row['event_count']),
    ...(error !== null && error !== undefined ? { error } : {}),
    fetchedAt: String(row['fetched_at']),
  };
}

function contractSpecFromRow(row: Record<string, unknown>): ContractSpecRecord {
  return {
    ...specSummary(row),
    entriesXdr: JSON.parse(String(row['entries_xdr'])) as string[],
  };
}

function transactionOf(row: Record<string, unknown>): TransactionRecord {
  const nullable = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
  const nullableInt = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
  const decodeError = row['decode_error'];
  return {
    txHash: String(row['tx_hash']),
    ledger: Number(row['ledger']),
    feeCharged: nullable(row['fee_charged']),
    resourceFee: nullable(row['resource_fee']),
    instructions: nullableInt(row['instructions']),
    diskReadBytes: nullableInt(row['disk_read_bytes']),
    writeBytes: nullableInt(row['write_bytes']),
    resultMetaXdr: nullable(row['result_meta_xdr']),
    capturedAt: String(row['captured_at']),
    ...(decodeError !== null && decodeError !== undefined ? { decodeError: String(decodeError) } : {}),
  };
}

function streamState(row: Record<string, unknown>): StreamState {
  return {
    key: String(row['key']),
    cursor: String(row['cursor']),
    ledger: Number(row['ledger']),
    updatedAt: String(row['updated_at']),
    ...(row['latest_ledger'] != null ? { latestLedger: Number(row['latest_ledger']) } : {}),
    ...(row['latest_ledger_seen_at'] != null ? { latestLedgerSeenAt: String(row['latest_ledger_seen_at']) } : {}),
    ...(row['failed_at'] != null
      ? {
          failedAt: String(row['failed_at']),
          ...(row['last_error'] != null ? { lastError: String(row['last_error']) } : {}),
        }
      : {}),
  };
}

/** Build the WHERE clause for a query, with `$n` placeholders. All conditions are ANDed. */
function buildWhere(query: EventQuery): { clause: string; values: unknown[] } {
  const conditions: string[] = [];
  const values: unknown[] = [];
  validateTypedFieldQuery(query);
  const param = (value: unknown): string => {
    values.push(value);
    return `$${values.length}`;
  };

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
  if (query.contractId) conditions.push(`contract_id = ${param(query.contractId)}`);
  if (query.contractIds !== undefined) {
    if (query.contractIds.length === 0) {
      // An explicitly empty list is the empty set: it must match nothing, not
      // become "no filter" and match everything.
      conditions.push('FALSE');
    } else {
      conditions.push(`contract_id IN (${query.contractIds.map((id) => param(id)).join(', ')})`);
    }
  }
  // #389: hidden contracts drop out of every query that does not name them.
  if (query.contractId === undefined && query.contractIds === undefined && query.includeHidden !== true) {
    conditions.push('contract_id NOT IN (SELECT contract_id FROM hidden_contracts)');
  }
  if (query.type !== undefined) conditions.push(`type = ${param(query.type)}`);
  if (query.txHash) conditions.push(`tx_hash = ${param(query.txHash)}`);
  if (query.search) {
    // A substring match over the stored JSON text, case-insensitive like the
    // SQLite trigram index; LIKE metacharacters in the input are escaped so they
    // match literally.
    const p = param(`%${likeEscape(query.search)}%`);
    conditions.push(`(topics_json::text ILIKE ${p} OR value_json::text ILIKE ${p})`);
  }
  if (query.address) {
    const muxedAddress = parseMuxedAddress(query.address);
    if (muxedAddress) {
      const baseAddress = param(muxedAddress.baseAddress);
      const muxedId = param(muxedAddress.muxedId);
      const position = query.addressPosition !== undefined ? ` AND position = ${param(query.addressPosition)}` : '';
      conditions.push(
        `id IN (SELECT event_id FROM event_addresses WHERE address = ${baseAddress} AND muxed_id = ${muxedId}${position})`,
      );
    } else {
      // IN (subquery), as in the SQLite store: a JOIN would multiply an event that
      // mentions the address at several positions before LIMIT sees it.
      // addressPosition narrows the same subquery (#147).
      const position =
        query.addressPosition !== undefined ? ` AND position = ${param(query.addressPosition)}` : '';
      conditions.push(
        `id IN (SELECT event_id FROM event_addresses WHERE address = ${param(query.address)}${position})`,
      );
    }
  }
  // Compared against undefined, not truthiness: index 0 is a real, common value.
  if (query.transactionIndex !== undefined) conditions.push(`transaction_index = ${param(query.transactionIndex)}`);
  if (query.operationIndex !== undefined) conditions.push(`operation_index = ${param(query.operationIndex)}`);
  if (query.fromLedger !== undefined) conditions.push(`ledger >= ${param(query.fromLedger)}`);
  if (query.toLedger !== undefined) conditions.push(`ledger <= ${param(query.toLedger)}`);
  if (query.fromTime !== undefined) conditions.push(`closed_at_unix >= ${param(query.fromTime)}`);
  if (query.toTime !== undefined) conditions.push(`closed_at_unix <= ${param(query.toTime)}`);
  if (query.indexedAfter !== undefined) conditions.push(`indexed_at > ${param(query.indexedAfter)}`);
  if (query.successfulOnly === true) conditions.push('in_successful_call = TRUE');
  if (query.typedField !== undefined) {
    const parts = [`field_name = ${param(query.typedField)}`];
    if (query.typedValue !== undefined) parts.push(`text_value = ${param(query.typedValue)}`);
    for (const [operator, value] of [
      ['>', query.typedGt],
      ['>=', query.typedGte],
      ['<', query.typedLt],
      ['<=', query.typedLte],
    ] as const) {
      if (value !== undefined) parts.push(`decimal_value ${operator} ${param(value)}::NUMERIC`);
    }
    conditions.push(`id IN (SELECT event_id FROM typed_event_fields WHERE ${parts.join(' AND ')})`);
  }

  // `topicTypes` runs parallel to `topics` (#146); see the SQLite store.
  const depth = Math.max(query.topics?.length ?? 0, query.topicTypes?.length ?? 0);
  for (let i = 0; i < depth; i++) {
    const topic = query.topics?.[i] ?? null;
    const type = query.topicTypes?.[i] ?? null;
    if (topic === null && type === null) continue;
    const column = TOPIC_COLUMNS[i];
    if (!column) {
      const parts = [`position = ${param(i)}`];
      if (topic !== null) parts.push(`topic = ${param(topic)}`);
      if (type !== null) parts.push(`type = ${param(type)}`);
      conditions.push(`id IN (SELECT event_id FROM event_topics WHERE ${parts.join(' AND ')})`);
      continue;
    }
    if (topic !== null) conditions.push(`${column} = ${param(topic)}`);
    if (type !== null) conditions.push(`${column}_type = ${param(type)}`);
  }

  if (query.topicsJsonPath !== undefined) {
    if (query.topicsJsonPath.trim() === '') {
      throw new RangeError('topicsJsonPath must not be empty');
    }
    // A malformed path otherwise fails deep inside query execution with a
    // driver-specific "invalid input syntax for type jsonpath" message;
    // jsonb_path_exists is still what performs the real parse/validation,
    // this just rejects the one trivially-wrong input up front.
    conditions.push(`jsonb_path_exists(topics_json, ${param(query.topicsJsonPath)}::jsonpath)`);
  }

  return { clause: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '', values };
}

/** The indexed topic columns, in position order — the only valid `topicN` names. */
const TOPIC_COLUMNS = ['topic0', 'topic1', 'topic2', 'topic3'] as const;

/**
 * Stable 64-bit signed key for `pg_advisory_lock(bigint)` from an arbitrary
 * shard name. FNV-1a over the UTF-8 bytes, folded into the signed range so the
 * same shard name always maps to the same lock across processes and restarts.
 */
function advisoryLockKey(key: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of new TextEncoder().encode(key)) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  // Postgres BIGINT is signed; reinterpret the top bit as the sign.
  const signed = hash >= 0x8000000000000000n ? hash - 0x10000000000000000n : hash;
  return signed.toString();
}

function likeEscape(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}
