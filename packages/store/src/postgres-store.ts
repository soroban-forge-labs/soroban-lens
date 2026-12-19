import { createReadStream, createWriteStream } from 'node:fs';
import { decodeContractCursor, encodeContractCursor } from './contract-cursor.js';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import {
  decodeEvent,
  topicKey,
  topicType,
  extractAddresses,
  parseMuxedAddress,
  transferToMuxedId,
} from './decode.js';
import { decodeTypedFields, decoderFromRecord, validateTypedFieldQuery } from './typed-fields.js';
import type { Logger } from './logger.js';
import { LATEST_SCHEMA_VERSION } from './schema.js';
import { POSTGRES_MIGRATIONS } from './postgres-schema.js';
import {
  normaliseLimit,
  MAX_QUERY_CONTRACT_IDS,
  resolvePruneFilter,
  type EventStore,
  type PruneFilter,
  type PruneToSizeResult,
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
  TopicCount,
  TimeBucket,
  TimeBucketCount,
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
}

const noopLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** Serialises concurrent migrators (two indexers starting together). */
const MIGRATION_LOCK_KEY = 7_265_810_221;

const SCHEMA_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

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
  readonly #pool: PgPool;
  readonly #ownsPool: boolean;
  readonly #log: Logger;
  readonly #countCacheTtlMs: number;
  readonly #now: () => number;
  readonly #maxSizeBytes: number | undefined;
  readonly #typedFieldIndex: boolean;
  readonly #countCache = new Map<string, { total: number; expiresAt: number }>();

  constructor(pool: PgPool, options: PostgresStoreOptions = {}, ownsPool = false) {
    this.#pool = pool;
    this.#ownsPool = ownsPool;
    this.#log = options.log ?? noopLogger;
    this.#countCacheTtlMs = options.countCacheTtlMs ?? 2000;
    this.#now = options.now ?? Date.now;
    this.#maxSizeBytes = options.maxSizeBytes;
    this.#typedFieldIndex = options.typedFieldIndex ?? false;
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

    const store = new PostgresEventStore(pool, options, ownsPool);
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
      `INSERT INTO event_quarantine (event_id, contract_id, ledger, payload, error, quarantined_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6)
       ON CONFLICT (event_id) DO NOTHING`,
      [
        raw.id,
        raw.contractId,
        raw.ledger,
        JSON.stringify(raw),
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
      const decoders = new Map<string, ReturnType<typeof decoderFromRecord>>();
      const summaryDeltas = new Map<
        string,
        { contractId: string; eventCount: number; firstLedger: number; lastLedger: number; lastSeenAt: string }
      >();
      for (const e of events) {
        // ON CONFLICT DO NOTHING gives idempotency on the event id, which is what
        // makes Module 1's at-least-once delivery safe to replay.
        const result = await db.query(INSERT_EVENT, insertParams(e));
        const changed = result.rowCount ?? 0;
        inserted += changed;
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
          await this.#insertAddresses(db, e.id, e);
          if (this.#typedFieldIndex) {
            let decoder = decoders.get(e.contractId);
            if (!decoders.has(e.contractId)) {
              const { rows } = await db.query('SELECT * FROM contract_specs WHERE contract_id = $1', [e.contractId]);
              decoder = this.#typedDecoder(rows[0] ? contractSpecFromRow(rows[0]) : null);
              decoders.set(e.contractId, decoder);
            }
            for (const field of decodeTypedFields(decoder ?? null, e)) {
              await db.query(
                `INSERT INTO typed_event_fields (event_id, field_name, field_type, text_value, numeric_value)
                 VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
                [e.id, field.name, field.type, field.textValue, field.numericValue],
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

  // ---------------------------------------------------------------------------
  // reads
  // ---------------------------------------------------------------------------

  async getEvent(id: string): Promise<LensEvent | null> {
    const { rows } = await this.#pool.query('SELECT * FROM events WHERE id = $1', [id]);
    return rows[0] ? rowToEvent(rows[0]) : null;
  }

  async queryEvents(query: EventQuery): Promise<EventPage> {
    const limit = normaliseLimit(query.limit);
    const order = query.order === 'asc' ? 'ASC' : 'DESC';
    const backward = query.direction === 'backward';
    const where = buildWhere(query);
    const { total, isEstimate } = query.skipTotal
      ? { total: 0, isEstimate: false }
      : await this.#countCached(where);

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
    const { rows } = await this.#pool.query(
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

  /** Is there any matching row past `id` in the direction of `op`? */
  async #existsBeyond(
    where: { clause: string; values: unknown[] },
    op: '<' | '>',
    id: string,
  ): Promise<boolean> {
    const values = [...where.values, id];
    const { rows } = await this.#pool.query(
      `SELECT 1 FROM events ${where.clause} ${where.clause ? 'AND' : 'WHERE'} id ${op} $${values.length} LIMIT 1`,
      values,
    );
    return rows.length > 0;
  }

  async countByTimeBucket(query: EventQuery, bucket: TimeBucket): Promise<TimeBucketCount[]> {
    const width = { minute: 60, hour: 3600, day: 86400 }[bucket];
    const where = buildWhere(query);
    // Integer division on BIGINT floors for the non-negative epochs stored here,
    // matching the SQLite store's bucket starts exactly.
    const { rows } = await this.#pool.query(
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

  async getLatestEventId(): Promise<string | null> {
    const { rows } = await this.#pool.query('SELECT MAX(id) AS id FROM events');
    const id = rows[0]?.['id'];
    return id === null || id === undefined ? null : String(id);
  }


  async #countCached(where: { clause: string; values: unknown[] }): Promise<{ total: number; isEstimate: boolean }> {
    const key = `${where.clause}\u0000${JSON.stringify(where.values)}`;
    if (this.#countCacheTtlMs > 0) {
      const cached = this.#countCache.get(key);
      if (cached && cached.expiresAt > this.#now()) return { total: cached.total, isEstimate: true };
    }
    const { rows } = await this.#pool.query(`SELECT COUNT(*)::int AS n FROM events ${where.clause}`, where.values);
    const total = Number(rows[0]?.['n'] ?? 0);
    if (this.#countCacheTtlMs > 0) {
      this.#countCache.set(key, { total, expiresAt: this.#now() + this.#countCacheTtlMs });
    }
    return { total, isEstimate: false };
  }

  async listContracts(limit = 100): Promise<ContractSummary[]> {
    const { rows } = await this.#pool.query(
      `SELECT contract_id,
              event_count,
              first_ledger,
              last_ledger,
              last_seen_at
       FROM contract_summaries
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
      Number((await this.#pool.query('SELECT COALESCE(MAX(ledger), 0) AS m FROM events')).rows[0]?.['m'] ?? 0);
    const { rows } = await this.#pool.query(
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
       ${c ? 'WHERE last_ledger < $3 OR (last_ledger = $3 AND contract_id COLLATE "C" > $4)' : ''}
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

  async summarizeAddress(address: string): Promise<AddressContractSummary[]> {
    const muxedAddress = parseMuxedAddress(address);
    const { rows } = await this.#pool.query(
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
    const { rows } = await this.#pool.query(
      `SELECT ${column} AS topic, COUNT(*)::int AS count
       FROM events
       WHERE contract_id = $1 AND ${column} IS NOT NULL
       GROUP BY ${column}
       ORDER BY count DESC, topic COLLATE "C" ASC
       LIMIT $2`,
      [contractId, normaliseLimit(limit)],
    );
    return rows.map((r) => ({ topic: String(r['topic']), count: Number(r['count']) }));
  }

  async countByTopic(limit = 50): Promise<TopicCount[]> {
    const { rows } = await this.#pool.query(
      `SELECT topic0 AS topic, COUNT(*)::int AS count
       FROM events
       WHERE topic0 IS NOT NULL
       GROUP BY topic0
       ORDER BY count DESC, topic COLLATE "C" ASC
       LIMIT $1`,
      [normaliseLimit(limit)],
    );
    return rows.map((r) => ({ topic: String(r['topic']), count: Number(r['count']) }));
  }

  async getStats(): Promise<StoreStats> {
    const { rows } = await this.#pool.query(
      `SELECT COUNT(*)::int AS event_count,
              COUNT(DISTINCT contract_id)::int AS contract_count,
              MIN(ledger) AS min_ledger,
              MAX(ledger) AS max_ledger,
              COUNT(decode_error)::int AS decode_error_count
       FROM events`,
    );
    const version = await this.#pool.query('SELECT COALESCE(MAX(version), 0)::int AS v FROM schema_migrations');
    const size = await this.#pool.query('SELECT pg_database_size(current_database())::text AS bytes');
    const quarantine = await this.#pool.query('SELECT COUNT(*)::int AS n FROM event_quarantine');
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
    };
  }

  // ---------------------------------------------------------------------------
  // contract specs and stream state
  // ---------------------------------------------------------------------------

  async saveContractSpec(record: ContractSpecRecord): Promise<void> {
    await this.#tx(async (db) => {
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
      if (!this.#typedFieldIndex) return;

      const decoder = this.#typedDecoder(record);
      await db.query(
        `DELETE FROM typed_event_fields
         WHERE event_id IN (SELECT id FROM events WHERE contract_id = $1)`,
        [record.contractId],
      );
      if (!decoder) return;
      const { rows } = await db.query('SELECT * FROM events WHERE contract_id = $1', [record.contractId]);
      for (const row of rows) {
        const event = rowToEvent(row);
        for (const field of decodeTypedFields(decoder, event)) {
          await db.query(
            `INSERT INTO typed_event_fields (event_id, field_name, field_type, text_value, numeric_value)