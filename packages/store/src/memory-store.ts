import { decodeEvent, topicKey } from './decode.js';
import { LATEST_SCHEMA_VERSION } from './schema.js';
import type { AggregateOp, AggregateResult, ContractSpecVersion, SavedQuery, TransactionRecord, CursorCheck, IngestGapRecord } from './types.js';
import type { DailyRollupRow, TypedFieldValuesPage, TypedFieldValuesQuery } from './analytics.js';
import type { VacuumResult } from './store.js';
import {
  normaliseLimit,
  resolvePruneFilter,
  streamEventsViaPaging,
  type EventStore,
  type PruneFilter,
  type PruneToSizeResult,
} from './store.js';
import type {
  AddressContractSummary,
  ContractPage,
  ContractSpecRecord,
  ContractSummary,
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

/**
 * A pure in-memory, pure-JS `EventStore` (#194).
 *
 * `SqliteEventStore` already supports `path: ':memory:'`, but that still
 * loads `node:sqlite` and runs every real migration — fine for integration
 * tests, overkill for a unit test that just wants a few events to query
 * against. `MemoryEventStore` has no native dependency and no migrations:
 * construction is instant and state is a few plain arrays/maps, which also
 * makes it easy to assert against directly in a test (`store.events`).
 *
 * Scope: correctness for the conformance suite's common paths — insert,
 * get, query (contract/type/topics/ledger & time bounds/address/cursor
 * paging/order), contract/topic aggregates, specs and stream state, prune,
 * and redecode. Full-text `search` is substring-matched rather than
 * trigram-indexed (same result set, no index), and typed-field range/equality
 * filters are not implemented — tests that need either of those should use a
 * real backend.
 */
export class MemoryEventStore implements EventStore {
  readonly backend = 'sqlite' as const;
  readonly #hidden = new Map<string, string>();

  async listTypedFieldValues(_query: TypedFieldValuesQuery): Promise<TypedFieldValuesPage> {
    return { values: [], nextCursor: null };
  }

  async listDailyRollup(_contractId?: string): Promise<DailyRollupRow[]> {
    return [];
  }

  async rebuildDailyRollup(): Promise<number> {
    return 0;
  }

  async hideContract(contractId: string): Promise<boolean> {
    if (this.#hidden.has(contractId)) return false;
    this.#hidden.set(contractId, new Date().toISOString());
    return true;
  }

  async unhideContract(contractId: string): Promise<boolean> {
    return this.#hidden.delete(contractId);
  }

  async listHiddenContracts(): Promise<{ contractId: string; hiddenAt: string }[]> {
    return [...this.#hidden].map(([contractId, hiddenAt]) => ({ contractId, hiddenAt }));
  }

  async vacuum(): Promise<VacuumResult> {
    return { beforeBytes: null, afterBytes: null };
  }

  events = new Map<string, LensEvent>();
  #specs = new Map<string, ContractSpecRecord>();
  #streams = new Map<string, StreamState>();
  #closed = false;

  async migrate(): Promise<void> {
    // Nothing to migrate: there is no schema.
  }

  async migrateDown(_toVersion: number): Promise<number[]> {
    return [];
  }

  async rebuildSearchIndex(): Promise<void> {
    // Search is computed on the fly; nothing to rebuild.
  }

  async exportSnapshot(_destPath: string, filter?: EventQuery): Promise<number> {
    const { events } = await this.queryEvents({ ...filter, limit: Number.MAX_SAFE_INTEGER, skipTotal: true });
    return events.length;
  }

  async importSnapshot(_srcPath: string): Promise<number> {
    return 0;
  }

  async checkpoint(): Promise<void> {
    // No WAL to checkpoint.
  }

  async insertEvents(raw: RawEventInput[]): Promise<number> {
    let inserted = 0;
    for (const input of raw) {
      if (this.events.has(input.id)) continue;
      this.events.set(input.id, decodeEvent(input));
      inserted++;
    }
    return inserted;
  }

  async insertDecoded(events: LensEvent[]): Promise<number> {
    let inserted = 0;
    for (const event of events) {
      if (this.events.has(event.id)) continue;
      this.events.set(event.id, event);
      inserted++;
    }
    return inserted;
  }

  async getEvent(id: string): Promise<LensEvent | null> {
    return this.events.get(id) ?? null;
  }

  #matches(event: LensEvent, query: EventQuery): boolean {
    if (query.contractId !== undefined && event.contractId !== query.contractId) return false;
    if (query.contractIds !== undefined && !query.contractIds.includes(event.contractId)) return false;
    if (query.type !== undefined && event.type !== query.type) return false;
    if (query.successfulOnly && !event.inSuccessfulContractCall) return false;
    if (query.fromLedger !== undefined && event.ledger < query.fromLedger) return false;
    if (query.toLedger !== undefined && event.ledger > query.toLedger) return false;
    if (query.txHash !== undefined && event.txHash !== query.txHash) return false;
    if (query.transactionIndex !== undefined && event.transactionIndex !== query.transactionIndex) return false;
    if (query.operationIndex !== undefined && event.operationIndex !== query.operationIndex) return false;
    if (query.indexedAfter !== undefined && !(event.indexedAt > query.indexedAfter)) return false;
    const closedUnix = Math.floor(new Date(event.ledgerClosedAt).getTime() / 1000);
    if (query.fromTime !== undefined && closedUnix < query.fromTime) return false;
    if (query.toTime !== undefined && closedUnix > query.toTime) return false;
    if (query.topics !== undefined) {
      for (let i = 0; i < query.topics.length; i++) {
        const want = query.topics[i];
        if (want === null || want === undefined) continue;
        if (topicKey(event.topics[i]) !== want) return false;
      }
    }
    if (query.topicTypes !== undefined) {
      for (let i = 0; i < query.topicTypes.length; i++) {
        const want = query.topicTypes[i];
        if (!want) continue;
        if (event.topics[i]?.type !== want) return false;
      }
    }
    if (query.address !== undefined) {
      const haystack = JSON.stringify([...event.topics, event.value]);
      if (!haystack.includes(query.address)) return false;
    }
    if (query.search !== undefined && query.search.length >= 3) {
      const haystack = JSON.stringify([...event.topics, event.value]).toLowerCase();
      if (!haystack.includes(query.search.toLowerCase())) return false;
    }
    return true;
  }

  async queryEvents(query: EventQuery): Promise<EventPage> {
    const order = query.order ?? 'desc';
    const limit = normaliseLimit(query.limit);
    let matched = [...this.events.values()]
      .filter((e) => this.#matches(e, query))
      .sort((a, b) => (order === 'asc' ? (a.id < b.id ? -1 : 1) : a.id < b.id ? 1 : -1));

    const total = matched.length;

    if (query.cursor !== undefined) {
      const direction = query.direction ?? 'forward';
      matched =
        direction === 'forward'
          ? matched.filter((e) => (order === 'asc' ? e.id > query.cursor! : e.id < query.cursor!))
          : matched.filter((e) => (order === 'asc' ? e.id < query.cursor! : e.id > query.cursor!));
    }

    const page = matched.slice(0, limit);
    const nextCursor = matched.length > limit ? page[page.length - 1]!.id : null;
    const prevCursor = query.cursor !== undefined && page.length > 0 ? page[0]!.id : null;

    return {
      events: page,
      nextCursor,
      prevCursor,
      total: query.skipTotal ? 0 : total,
    };
  }

  streamEvents(query?: EventQuery): AsyncIterable<LensEvent> {
    return streamEventsViaPaging((q) => this.queryEvents(q), query);
  }

  async getLatestEventId(): Promise<string | null> {
    let latest: string | null = null;
    for (const id of this.events.keys()) {
      if (latest === null || id > latest) latest = id;
    }
    return latest;
  }

  #summaries(): Map<string, ContractSummary> {
    const out = new Map<string, ContractSummary>();
    for (const e of this.events.values()) {
      const existing = out.get(e.contractId);
      if (!existing) {
        out.set(e.contractId, {
          contractId: e.contractId,
          eventCount: 1,
          firstLedger: e.ledger,
          lastLedger: e.ledger,
          lastSeenAt: e.indexedAt,
        });
      } else {
        existing.eventCount++;
        existing.firstLedger = Math.min(existing.firstLedger, e.ledger);
        existing.lastLedger = Math.max(existing.lastLedger, e.ledger);
        if (e.indexedAt > existing.lastSeenAt) existing.lastSeenAt = e.indexedAt;
      }
    }
    return out;
  }

  async listContracts(limit = 50): Promise<ContractSummary[]> {
    return [...this.#summaries().values()].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt)).slice(0, limit);
  }

  async listContractsPage(limit = 50, cursor?: string): Promise<ContractPage> {
    let contracts = [...this.#summaries().values()].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
    if (cursor !== undefined) {
      const idx = contracts.findIndex((c) => c.contractId === cursor);
      contracts = idx >= 0 ? contracts.slice(idx + 1) : contracts;
    }
    const page = contracts.slice(0, limit);
    return { contracts: page, nextCursor: contracts.length > limit ? page[page.length - 1]!.contractId : null };
  }

  async summarizeAddress(address: string): Promise<AddressContractSummary[]> {
    const out = new Map<string, AddressContractSummary>();
    for (const e of this.events.values()) {
      if (!JSON.stringify([...e.topics, e.value]).includes(address)) continue;
      const existing = out.get(e.contractId);
      if (!existing) {
        out.set(e.contractId, { contractId: e.contractId, eventCount: 1, firstLedger: e.ledger, lastLedger: e.ledger });
      } else {
        existing.eventCount++;
        existing.firstLedger = Math.min(existing.firstLedger, e.ledger);
        existing.lastLedger = Math.max(existing.lastLedger, e.ledger);
      }
    }
    return [...out.values()];
  }

  async listTopics(
    contractId: string,
    options?: number | ListTopicsOptions,
  ): Promise<{ topic: string; count: number }[]> {
    const opts = typeof options === 'number' ? { limit: options } : (options ?? {});
    const position = opts.position ?? 0;
    const counts = new Map<string, number>();
    for (const e of this.events.values()) {
      if (e.contractId !== contractId) continue;
      const key = topicKey(e.topics[position]);
      if (key === null) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([topic, count]) => ({ topic, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, opts.limit ?? 50);
  }

  async countByTopic(limit = 50): Promise<TopicCount[]> {
    const counts = new Map<string, number>();
    for (const e of this.events.values()) {
      const key = topicKey(e.topics[0]);
      if (key === null) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([topic, count]) => ({ topic, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, limit);
  }

  async countByTimeBucket(query: EventQuery, bucket: TimeBucket): Promise<TimeBucketCount[]> {
    const widthSec = bucket === 'minute' ? 60 : bucket === 'hour' ? 3600 : 86400;
    const buckets = new Map<number, TimeBucketCount>();
    for (const e of this.events.values()) {
      if (!this.#matches(e, { ...query, limit: undefined, cursor: undefined, order: undefined })) continue;
      const unix = Math.floor(new Date(e.ledgerClosedAt).getTime() / 1000);
      const start = Math.floor(unix / widthSec) * widthSec;
      const existing = buckets.get(start);
      if (!existing) {
        buckets.set(start, { start, count: 1, firstLedger: e.ledger, lastLedger: e.ledger });
      } else {
        existing.count++;
        existing.firstLedger = Math.min(existing.firstLedger, e.ledger);
        existing.lastLedger = Math.max(existing.lastLedger, e.ledger);
      }
    }
    return [...buckets.values()].sort((a, b) => a.start - b.start);
  }

  async getStats(): Promise<StoreStats> {
    let minLedger: number | null = null;
    let maxLedger: number | null = null;
    let decodeErrorCount = 0;
    for (const e of this.events.values()) {
      if (minLedger === null || e.ledger < minLedger) minLedger = e.ledger;
      if (maxLedger === null || e.ledger > maxLedger) maxLedger = e.ledger;
      if (e.decodeError) decodeErrorCount++;
    }
    return {
      eventCount: this.events.size,
      contractCount: this.#summaries().size,
      minLedger,
      maxLedger,
      schemaVersion: LATEST_SCHEMA_VERSION,
      xdrCompressionRatio: null,
      quarantineCount: 0,
      decodeErrorCount,
      sizeBytes: null,
      walSizeBytes: null,
    };
  }

  async saveContractSpec(record: ContractSpecRecord): Promise<void> {
    this.#specs.set(record.contractId, record);
  }

  async getContractSpec(contractId: string): Promise<ContractSpecRecord | null> {
    return this.#specs.get(contractId) ?? null;
  }

  async listContractSpecVersions(_contractId: string): Promise<ContractSpecVersion[]> {
    return [];
  }

  async getLedgerSummary(sequence: number): Promise<{ ledger: number; closedAt: string; eventCount: number } | null> {
    const inLedger = [...this.events.values()].filter((e) => e.ledger === sequence);
    if (inLedger.length === 0) return null;
    return { ledger: sequence, closedAt: inLedger[0]!.ledgerClosedAt, eventCount: inLedger.length };
  }

  readonly #queries = new Map<string, SavedQuery>();

  async aggregateTypedField(_query: EventQuery, fieldName: string, op: AggregateOp, bucket?: TimeBucket): Promise<AggregateResult> {
    return { op, typedField: fieldName, ...(bucket ? { bucket, buckets: [] } : { value: '0' }) };
  }

  async saveQuery(query: EventQuery): Promise<string> {
    const id = (this.#queries.size + 1).toString(36).padStart(6, '0');
    this.#queries.set(id, { id, query, createdAt: new Date().toISOString() });
    return id;
  }

  async getQuery(id: string): Promise<SavedQuery | null> {
    return this.#queries.get(id) ?? null;
  }

  async listQueries(): Promise<SavedQuery[]> {
    return [...this.#queries.values()].reverse();
  }

  readonly #transactions = new Map<string, TransactionRecord>();

  async saveTransaction(record: TransactionRecord): Promise<void> {
    this.#transactions.set(record.txHash, record);
  }

  async getTransaction(txHash: string): Promise<TransactionRecord | null> {
    return this.#transactions.get(txHash) ?? null;
  }

  async verifyCursors(): Promise<CursorCheck[]> {
    return [];
  }

  async dropDecodedBefore(_olderThanDays: number): Promise<number> {
    return 0;
  }

  async repairAllContractSummaries(): Promise<string[]> {
    return [];
  }

  readonly #gaps: IngestGapRecord[] = [];

  async recordIngestGap(gap: IngestGapRecord): Promise<void> {
    this.#gaps.push(gap);
  }

  async listIngestGaps(): Promise<IngestGapRecord[]> {
    return [...this.#gaps];
  }

  async listContractSpecs(): Promise<Omit<ContractSpecRecord, 'entriesXdr'>[]> {
    return [...this.#specs.values()]
      .sort((a, b) => a.contractId.localeCompare(b.contractId))
      .map(({ entriesXdr: _entriesXdr, ...rest }) => rest);
  }

  async saveStreamState(state: StreamState): Promise<void> {
    this.#streams.set(state.key, state);
  }

  async loadStreamState(key: string): Promise<StreamState | null> {
    return this.#streams.get(key) ?? null;
  }

  async listStreamStates(): Promise<StreamState[]> {
    return [...this.#streams.values()];
  }

  async healthCheck(): Promise<{ ok: boolean; detail: string }> {
    return this.#closed ? { ok: false, detail: 'closed' } : { ok: true, detail: 'memory' };
  }

  async writeProbe(): Promise<{ ok: boolean; detail: string }> {
    return this.healthCheck();
  }

  async pruneBefore(ledger: number): Promise<number> {
    return this.prune({ beforeLedger: ledger });
  }

  async prune(filter: PruneFilter): Promise<number> {
    const resolved = resolvePruneFilter(filter, Date.now());
    let removed = 0;
    for (const [id, e] of this.events) {
      if (resolved.contractId !== undefined && e.contractId !== resolved.contractId) continue;
      if (resolved.beforeLedger !== undefined && e.ledger >= resolved.beforeLedger) continue;
      if (
        resolved.beforeClosedAtUnix !== undefined &&
        Math.floor(new Date(e.ledgerClosedAt).getTime() / 1000) >= resolved.beforeClosedAtUnix
      )
        continue;
      this.events.delete(id);
      removed++;
    }
    return removed;
  }

  async deleteEvents(ids: string[]): Promise<number> {
    let removed = 0;
    for (const id of ids) {
      if (this.events.delete(id)) removed++;
    }
    return removed;
  }

  async pruneToSize(_targetBytes: number): Promise<PruneToSizeResult> {
    // There is no on-disk size for an in-memory store; nothing to do.
    return { rowsRemoved: 0, ledgersRemoved: 0, highestPrunedLedger: null, sizeBytesAfter: 0, withinTarget: true };
  }

  async redecode(_all?: boolean): Promise<number> {
    // Decoding happens once on insert from the same decoder every store uses;
    // there is no separately-stored raw XDR path to re-run it over here.
    return 0;
  }

  async checkIntegrity(): Promise<{ kind: 'event' | 'contract_summary'; id: string; problems: string[] }[]> {
    return [];
  }

  async repairRow(_id: string): Promise<void> {
    // No derived columns to recompute.
  }

  async repairContractSummary(_contractId: string): Promise<void> {
    // Summaries are computed on the fly from `events`; nothing to repair.
  }

  async close(): Promise<void> {
    this.#closed = true;
  }
}
