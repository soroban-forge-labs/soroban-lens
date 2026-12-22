import { Worker } from 'node:worker_threads';
import { SqliteEventStore, type SqliteStoreOptions } from './sqlite-store.js';
import {
  reviveError,
  type PoolRequest,
  type PoolResponse,
  type ReadMethod,
  type ReadWorkerData,
} from './pool-protocol.js';
import type { ContractSpecVersion, ListTopicsOptions, StoreStatsOptions } from './types.js';
import {
  streamEventsViaPaging,
  type EventStore,
  type PruneFilter,
  type PruneOptions,
  type PruneToSizeResult,
  type VacuumResult,
} from './store.js';
import type { DailyRollupRow, IntegrityProblem, TypedFieldValuesPage, TypedFieldValuesQuery } from './analytics.js';
import type {
  AddressContractSummary,
  ContractPage,
  ContractSpecRecord,
  ContractSummary,
  CursorCheck,
  EventPage,
  EventQuery,
  LensEvent,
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
} from './types.js';

export interface PooledStoreOptions extends SqliteStoreOptions {
  /**
   * How many read threads to run. Defaults to 2, which is enough to stop one
   * expensive query monopolising the store: one worker grinds, the other serves
   * everything else.
   *
   * Each worker is a thread and its own SQLite connection, so this is not free
   * — and because `node:sqlite` is synchronous, a worker serves exactly one
   * query at a time. More workers buy concurrency, not throughput per query.
   */
  poolSize?: number;
  /**
   * How many threads decode XDR payloads during backfill/insert. Defaults to
   * `poolSize` (or 2 when that is unset). Decoding is pure CPU work, so unlike
   * reads these workers hold no SQLite connection and can be sized to the
   * machine's cores. Output order is preserved regardless of size.
   */
  decodePoolSize?: number;
}

const DEFAULT_POOL_SIZE = 2;
const DEFAULT_DECODE_POOL_SIZE = 2;

interface Pending {
  readonly request: PoolRequest;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

interface Slot {
  readonly worker: Worker;
  /** The job this worker is running, or null when it is idle. */
  inFlight: Pending | null;
  alive: boolean;
}

interface DecodePending {
  readonly seq: number;
  readonly payload: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

type DecodeWorkerResponse =
  | { kind: 'ready' }
  | { kind: 'result'; seq: number; value: unknown }
  | { kind: 'error'; seq: number; error: { name: string; message: string; stack?: string } };

interface DecodeSlot {
  readonly worker: Worker;
  inFlight: DecodePending | null;
  alive: boolean;
}

/**
 * An `EventStore` that runs reads on a small pool of worker threads, each with
 * its own read-only connection, and keeps writes on the calling thread (#159).
 *
 * `node:sqlite` is synchronous, so every method of `SqliteEventStore` does its
 * work on the event loop of whichever thread calls it. In the API that is the
 * thread serving HTTP: one full-text search or `COUNT(*)` over a large table and
 * health checks, other requests and the SSE poll tick all wait behind it.
 * Moving reads to threads does not make any single query faster — it stops one
 * query from being everyone else's problem.
 *
 * Writes are not pooled. SQLite has one writer, the schema belongs to it, and
 * the issue asked only for reads to move; `insertEvents` and friends run on the
 * calling thread exactly as before.
 */
export class PooledSqliteEventStore implements EventStore {
  readonly backend = 'sqlite' as const;
  readonly #writer: SqliteEventStore;
  readonly #slots: Slot[] = [];
  /** Jobs waiting for a worker, oldest first. */
  readonly #queue: Pending[] = [];
  readonly #inFlight = new Map<number, Pending>();
  readonly #decodeSlots: DecodeSlot[] = [];
  readonly #decodeQueue: DecodePending[] = [];
  readonly #decodeInFlight = new Map<number, DecodePending>();
  #decodeSeq = 0;
  #seq = 0;
  #closed = false;

  private constructor(writer: SqliteEventStore) {
    this.#writer = writer;
  }

  /**
   * Open the writer connection, spawn the read workers and wait for each to
   * report its connection usable.
   *
   * A factory rather than a constructor because spawning a thread is async —
   * the same reason `PostgresEventStore.connect` exists.
   */
  static async open(options: PooledStoreOptions): Promise<PooledSqliteEventStore> {
    const poolSize = options.poolSize ?? DEFAULT_POOL_SIZE;
    if (!Number.isInteger(poolSize) || poolSize < 1) {
      throw new Error(`poolSize must be a positive integer, got ${String(options.poolSize)}`);
    }
    // Each worker opens the path independently, and ':memory:' means "a fresh
    // private database" to every one of them. A pool over it would read empty
    // tables while the writer's rows sat in another thread's heap.
    if (options.path === ':memory:') {
      throw new Error('PooledSqliteEventStore needs a file path; :memory: is private to one connection');
    }

    const decodePoolSize = options.decodePoolSize ?? poolSize ?? DEFAULT_DECODE_POOL_SIZE;
    if (!Number.isInteger(decodePoolSize) || decodePoolSize < 1) {
      throw new Error(
        `decodePoolSize must be a positive integer, got ${String(options.decodePoolSize)}`,
      );
    }

    const { poolSize: _poolSize, decodePoolSize: _decodePoolSize, ...writerOptions } = options;
    const writer = new SqliteEventStore(writerOptions);
    const store = new PooledSqliteEventStore(writer);

    try {
      await Promise.all([
        ...Array.from({ length: poolSize }, () => store.#spawn(options)),
        ...Array.from({ length: decodePoolSize }, () => store.#spawnDecode()),
      ]);
    } catch (error) {
      // Leave nothing running behind a failed open.
      await store.close();
      throw error;
    }
    return store;
  }

  /** The database file every connection in this pool is open on. */
  get path(): string {
    return this.#writer.path;
  }

  /** How many read workers are alive. */
  get poolSize(): number {
    return this.#slots.filter((slot) => slot.alive).length;
  }

  /** How many decode workers are alive. */
  get decodePoolSize(): number {
    return this.#decodeSlots.filter((slot) => slot.alive).length;
  }

  async #spawn(options: PooledStoreOptions): Promise<void> {
    const workerData: ReadWorkerData = {
      path: options.path,
      countCacheTtlMs: options.countCacheTtlMs,
      forceDisableFts5: options.forceDisableFts5,
    };
    const worker = new Worker(new URL('./read-worker.js', import.meta.url), { workerData });
    // Tracked from the moment it is spawned, not from the moment it is usable:
    // a worker whose connection failed to open is still a live thread, and
    // close() has to be able to reach it. `alive` gates dispatch, not cleanup.
    const slot: Slot = { worker, inFlight: null, alive: false };
    this.#slots.push(slot);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (error?: Error): void => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve();
      };

      worker.on('message', (message: PoolResponse) => {
        switch (message.kind) {
          case 'ready':
            slot.alive = true;
            settle();
            // An idle worker must not hold the process open; #assign refs it
            // again for the duration of a job.
            worker.unref();
            return;
          case 'failed':
            slot.alive = false;
            settle(reviveError(message.error));
            return;
          case 'result':
            this.#settle(slot, message.seq, (pending) => {
              pending.resolve(message.value);
            });
            return;
          case 'error':
            this.#settle(slot, message.seq, (pending) => {
              pending.reject(reviveError(message.error));
            });
            return;
        }
      });

      worker.on('error', (error: Error) => {
        this.#fail(slot, error);
        settle(error);
      });

      worker.on('exit', (code) => {
        this.#fail(slot, new Error(`read worker exited with code ${code}`));
        settle(new Error(`read worker exited with code ${code} before it was ready`));
      });
    });
  }

  async #spawnDecode(): Promise<void> {
    const worker = new Worker(new URL('./decode-worker.js', import.meta.url));
    const slot: DecodeSlot = { worker, inFlight: null, alive: false };
    this.#decodeSlots.push(slot);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (error?: Error): void => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve();
      };

      worker.on('message', (message: DecodeWorkerResponse) => {
        switch (message.kind) {
          case 'ready':
            slot.alive = true;
            settle();
            worker.unref();
            return;
          case 'result':
            this.#settleDecode(slot, message.seq, (pending) => {
              pending.resolve(message.value);
            });
            return;
          case 'error':
            this.#settleDecode(slot, message.seq, (pending) => {
              pending.reject(reviveError(message.error));
            });
            return;
        }
      });

      worker.on('error', (error: Error) => {
        this.#failDecode(slot, error);
        settle(error);
      });

      worker.on('exit', (code) => {
        const error = new Error(`decode worker exited with code ${code}`);
        this.#failDecode(slot, error);
        settle(error);
      });
    });
  }

  #settleDecode(
    slot: DecodeSlot,
    seq: number,
    finish: (pending: DecodePending) => void,
  ): void {
    const pending = this.#decodeInFlight.get(seq);
    this.#decodeInFlight.delete(seq);
    if (slot.inFlight?.seq === seq) slot.inFlight = null;
    slot.worker.unref();
    if (pending) finish(pending);
    this.#drainDecode();
  }

  #failDecode(slot: DecodeSlot, error: Error): void {
    slot.alive = false;
    const pending = slot.inFlight;
    slot.inFlight = null;
    if (pending) {
      this.#decodeInFlight.delete(pending.seq);
      pending.reject(error);
    }
    if (this.#closed) return;
    if (this.#decodeSlots.every((other) => !other.alive)) {
      while (this.#decodeQueue.length > 0) {
        this.#decodeQueue.shift()?.reject(new Error(`every decode worker has died: ${error.message}`));
      }
    }
  }

  #drainDecode(): void {
    for (const slot of this.#decodeSlots) {
      if (this.#decodeQueue.length === 0) return;
      if (!slot.alive || slot.inFlight !== null) continue;
      const pending = this.#decodeQueue.shift();
      if (pending) this.#assignDecode(slot, pending);
    }
  }

  #assignDecode(slot: DecodeSlot, pending: DecodePending): void {
    slot.inFlight = pending;
    this.#decodeInFlight.set(pending.seq, pending);
    slot.worker.ref();
    slot.worker.postMessage({ seq: pending.seq, payload: pending.payload });
  }

  /**
   * Decode raw XDR payloads on the decode pool, preserving input order.
   *
   * Each payload is dispatched independently so the pool can spread the work,
   * but the returned array is assembled by original index — a slow payload
   * never reorders the output relative to single-threaded decoding.
   */
  async decodeEvents(payloads: string[]): Promise<LensEvent[]> {
    if (this.#closed) throw new Error('store is closed');
    if (payloads.length === 0) return [];
    if (this.#decodeSlots.every((slot) => !slot.alive)) {
      throw new Error('no decode workers are alive');
    }
    const results = await Promise.all(
      payloads.map((payload) => this.#decodeOne(payload)),
    );
    return results;
  }

  #decodeOne(payload: string): Promise<LensEvent> {
    const seq = this.#decodeSeq++;
    return new Promise<LensEvent>((resolve, reject) => {
      const pending: DecodePending = {
        seq,
        payload,
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      const idle = this.#decodeSlots.find((slot) => slot.alive && slot.inFlight === null);
      if (idle) this.#assignDecode(idle, pending);
      else this.#decodeQueue.push(pending);
    });
  }

  #settle(slot: Slot, seq: number, finish: (pending: Pending) => void): void {
    const pending = this.#inFlight.get(seq);
    this.#inFlight.delete(seq);
    if (slot.inFlight?.request.seq === seq) slot.inFlight = null;
    slot.worker.unref();
    if (pending) finish(pending);
    this.#drain();
  }

  /** A worker died: fail whatever it was running and stop handing it work. */
  #fail(slot: Slot, error: Error): void {
    slot.alive = false;
    const pending = slot.inFlight;
    slot.inFlight = null;
    if (pending) {
      this.#inFlight.delete(pending.request.seq);
      pending.reject(error);
    }
    if (this.#closed) return;
    // With no workers left there is nothing to drain onto, and a queued job
    // would otherwise wait forever.
    if (this.#slots.every((other) => !other.alive)) {
      while (this.#queue.length > 0) {
        this.#queue.shift()?.reject(new Error(`every read worker has died: ${error.message}`));
      }
    }
  }

  /**
   * Hand queued jobs to idle workers.
   *
   * Least-busy, not round-robin: a worker inside a synchronous SQLite call is
   * fully occupied, so "idle" is binary. Round-robin would still park a cheap
   * read behind the slow one it happened to be queued behind, which is the
   * exact failure this class exists to remove.
   */
  #drain(): void {
    for (const slot of this.#slots) {
      if (this.#queue.length === 0) return;
      if (!slot.alive || slot.inFlight !== null) continue;
      const pending = this.#queue.shift();
      if (pending) this.#assign(slot, pending);
    }
  }

  #assign(slot: Slot, pending: Pending): void {
    slot.inFlight = pending;
    this.#inFlight.set(pending.request.seq, pending);
    slot.worker.ref();
    slot.worker.postMessage(pending.request);
  }

  #read<T>(method: ReadMethod, args: unknown[]): Promise<T> {
    if (this.#closed) return Promise.reject(new Error('store is closed'));
    if (this.#slots.every((slot) => !slot.alive)) {
      return Promise.reject(new Error('no read workers are alive'));
    }
    const request: PoolRequest = { seq: this.#seq++, method, args };
    return new Promise<T>((resolve, reject) => {
      const pending: Pending = {
        request,
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      const idle = this.#slots.find((slot) => slot.alive && slot.inFlight === null);
      if (idle) this.#assign(idle, pending);
      else this.#queue.push(pending);
    });
  }

  // ---------------------------------------------------------------------------
  // Pooled reads.
  // ---------------------------------------------------------------------------

  async getEvent(id: string): Promise<LensEvent | null> {
    return this.#read('getEvent', [id]);
  }

  async queryEvents(query: EventQuery): Promise<EventPage> {
    return this.#read('queryEvents', [query]);
  }

  async listContracts(limit?: number): Promise<ContractSummary[]> {
    return this.#read('listContracts', [limit]);
  }

  async listContractsPage(limit?: number, cursor?: string): Promise<ContractPage> {
    return this.#read('listContractsPage', [limit, cursor]);
  }

  async summarizeAddress(address: string): Promise<AddressContractSummary[]> {
    return this.#read('summarizeAddress', [address]);
  }

  async getLedgerSummary(sequence: number): Promise<{ ledger: number; closedAt: string; eventCount: number } | null> {
    return this.#read('getLedgerSummary', [sequence]);
  }

  async listTopAddresses(
    contractId: string,
    field: string,
    limit?: number,
  ): Promise<{ address: string; count: number }[]> {
    return this.#read('listTopAddresses', [contractId, field, limit]);
  }

  async listTopics(
    contractId: string,
    options?: number | ListTopicsOptions,
  ): Promise<{ topic: string; count: number }[]> {
    return this.#read('listTopics', [contractId, options]);
  }

  async countByTopic(limit?: number): Promise<TopicCount[]> {
    return this.#read('countByTopic', [limit]);
  }

  async countByTimeBucket(query: EventQuery, bucket: TimeBucket): Promise<TimeBucketCount[]> {
    return this.#read('countByTimeBucket', [query, bucket]);
  }

  async listTypedFieldValues(query: TypedFieldValuesQuery): Promise<TypedFieldValuesPage> {
    return this.#read('listTypedFieldValues', [query]);
  }

  async listDailyRollup(contractId?: string): Promise<DailyRollupRow[]> {
    return this.#read('listDailyRollup', [contractId]);
  }

  async aggregateTypedField(
    query: EventQuery,
    fieldName: string,
    op: AggregateOp,
    bucket?: TimeBucket,
  ): Promise<AggregateResult> {
    return this.#read('aggregateTypedField', [query, fieldName, op, bucket]);
  }

  async getStats(options?: StoreStatsOptions): Promise<StoreStats> {
    return this.#read('getStats', [options]);
  }

  async vacuum(): Promise<VacuumResult> {
    return this.#writer.vacuum();
  }

  async healthCheck(): Promise<{ ok: boolean; detail: string }> {
    return this.#read('healthCheck', []);
  }

  async getContractSpec(contractId: string): Promise<ContractSpecRecord | null> {
    return this.#read('getContractSpec', [contractId]);
  }

  async listContractSpecVersions(contractId: string): Promise<ContractSpecVersion[]> {
    return this.#read('listContractSpecVersions', [contractId]);
  }

  async listContractSpecs(): Promise<Omit<ContractSpecRecord, 'entriesXdr'>[]> {
    return this.#read('listContractSpecs', []);
  }

  async loadStreamState(key: string): Promise<StreamState | null> {
    return this.#read('loadStreamState', [key]);
  }

  async listStreamStates(): Promise<StreamState[]> {
    return this.#read('listStreamStates', []);
  }

  async checkIntegrity(): Promise<IntegrityProblem[]> {
    return this.#read('checkIntegrity', []);
  }

  async verifyCursors(): Promise<CursorCheck[]> {
    return this.#read('verifyCursors', []);
  }

  // ---------------------------------------------------------------------------
  // Kept on the calling thread.
  // ---------------------------------------------------------------------------

  /**
   * Not pooled, deliberately. This is `SELECT MAX(id)` on an indexed column —
   * microseconds — and the API calls it once per request to build an `ETag`.
   * A worker round trip costs more than the query does, so pooling it would
   * make every conditional request slower to fix a stall it never caused.
   */
  async getLatestEventId(): Promise<string | null> {
    return this.#writer.getLatestEventId();
  }

  async migrate(): Promise<void> {
    return this.#writer.migrate();
  }

  async migrateDown(toVersion: number): Promise<number[]> {
    return this.#writer.migrateDown(toVersion);
  }

  async rebuildSearchIndex(): Promise<void> {
    return this.#writer.rebuildSearchIndex();
  }

  async rebuildDailyRollup(): Promise<number> {
    return this.#writer.rebuildDailyRollup();
  }

  async hideContract(contractId: string): Promise<boolean> {
    return this.#writer.hideContract(contractId);
  }

  async unhideContract(contractId: string): Promise<boolean> {
    return this.#writer.unhideContract(contractId);
  }

  async listHiddenContracts(): Promise<{ contractId: string; hiddenAt: string }[]> {
    return this.#read('listHiddenContracts', []);
  }

  /** Writes: `VACUUM INTO` a temp file, then reads it back through a second connection. */
  async exportSnapshot(destPath: string, filter?: EventQuery): Promise<number> {
    return this.#writer.exportSnapshot(destPath, filter);
  }

  async importSnapshot(srcPath: string): Promise<number> {
    return this.#writer.importSnapshot(srcPath);
  }

  /** `PRAGMA wal_checkpoint` is a write, whatever its shape suggests. */
  async checkpoint(mode?: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE'): Promise<void> {
    return this.#writer.checkpoint(mode);
  }

  async insertEvents(events: RawEventInput[]): Promise<number> {
    return this.#writer.insertEvents(events);
  }

  /**
   * Backfill helper: decode raw XDR payloads on the decode pool, then insert
   * the decoded events. Output order matches single-threaded decoding.
   */
  async backfillEvents(payloads: string[]): Promise<number> {
    const decoded = await this.decodeEvents(payloads);
    return this.#writer.insertDecoded(decoded);
  }

  async insertDecoded(events: LensEvent[]): Promise<number> {
    return this.#writer.insertDecoded(events);
  }

  async saveContractSpec(record: ContractSpecRecord): Promise<void> {
    return this.#writer.saveContractSpec(record);
  }

  async saveQuery(query: EventQuery): Promise<string> {
    return this.#writer.saveQuery(query);
  }

  async getQuery(id: string): Promise<SavedQuery | null> {
    return this.#writer.getQuery(id);
  }

  async listQueries(): Promise<SavedQuery[]> {
    return this.#writer.listQueries();
  }

  async saveStreamState(state: StreamState): Promise<void> {
    return this.#writer.saveStreamState(state);
  }

  async saveTransaction(record: TransactionRecord): Promise<void> {
    return this.#writer.saveTransaction(record);
  }

  async getTransaction(txHash: string): Promise<TransactionRecord | null> {
    return this.#read('getTransaction', [txHash]);
  }

  async recordIngestGap(gap: IngestGapRecord): Promise<void> {
    return this.#writer.recordIngestGap(gap);
  }
  async listIngestGaps(): Promise<IngestGapRecord[]> {
    return this.#read('listIngestGaps', []);
  }


  /** Writes on purpose, and takes the write lock. Never a read worker's job. */
  async writeProbe(): Promise<{ ok: boolean; detail: string }> {
    return this.#writer.writeProbe();
  }

  async pruneBefore(ledger: number): Promise<number> {
    return this.#writer.pruneBefore(ledger);
  }

  async prune(filter: PruneFilter, options?: PruneOptions): Promise<number> {
    return this.#writer.prune(filter, options);
  }

  async deleteEvents(ids: string[]): Promise<number> {
    return this.#writer.deleteEvents(ids);
  }

  async pruneToSize(targetBytes: number, chunkLedgers?: number): Promise<PruneToSizeResult> {
    return this.#writer.pruneToSize(targetBytes, chunkLedgers);
  }

  async redecode(all?: boolean): Promise<number> {
    return this.#writer.redecode(all);
  }

  async repairRow(id: string): Promise<void> {
    return this.#writer.repairRow(id);
  }

  async repairContractSummary(contractId: string): Promise<void> {
    return this.#writer.repairContractSummary(contractId);
  }

  streamEvents(query?: EventQuery): AsyncIterable<LensEvent> {
    return streamEventsViaPaging((q) => this.queryEvents(q), query);
  }

  async repairAllContractSummaries(): Promise<string[]> {
    return this.#writer.repairAllContractSummaries();
  }

  async dropDecodedBefore(olderThanDays: number): Promise<number> {
    return this.#writer.dropDecodedBefore(olderThanDays);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;

    while (this.#queue.length > 0) {
      this.#queue.shift()?.reject(new Error('store is closed'));
    }
    for (const pending of this.#inFlight.values()) {
      pending.reject(new Error('store is closed'));
    }
    this.#inFlight.clear();

    while (this.#decodeQueue.length > 0) {
      this.#decodeQueue.shift()?.reject(new Error('store is closed'));
    }
    for (const pending of this.#decodeInFlight.values()) {
      pending.reject(new Error('store is closed'));
    }
    this.#decodeInFlight.clear();

    // Every spawned worker, not only the usable ones: one that failed to open
    // its connection is still a thread holding this process open.
    await Promise.all([
      ...this.#slots.map(async (slot) => {
        slot.inFlight = null;
        slot.alive = false;
        await slot.worker.terminate();
      }),
      ...this.#decodeSlots.map(async (slot) => {
        slot.inFlight = null;
        slot.alive = false;
        await slot.worker.terminate();
      }),
    ]);
    await this.#writer.close();
  }
}
