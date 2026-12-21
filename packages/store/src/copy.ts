/**
 * #394: copy one EventStore into another (in practice SQLite -> Postgres),
 * streaming events in id order in batches, plus contract specs and stream
 * cursors, with a resumable checkpoint kept in the target.
 *
 * Every step is idempotent: specs are upserts, events are inserted with the
 * store's own ON CONFLICT DO NOTHING on the event id, and stream states are
 * upserts. A copy that dies part-way is resumed by running it again; the
 * checkpoint only saves re-reading what was already copied.
 */
import { createHash } from 'node:crypto';
import { batchChecksum } from './analytics.js';
import type { EventStore } from './store.js';
import type { LensEvent } from './types.js';

export const DEFAULT_COPY_BATCH_SIZE = 500;
/** Stream-state keys with this prefix are copy checkpoints, never copied themselves. */
export const COPY_CHECKPOINT_PREFIX = 'copy:';

export interface CopyStoreOptions {
  /** Events per batch, 1..1000. Defaults to DEFAULT_COPY_BATCH_SIZE. */
  batchSize?: number;
  /**
   * Names the checkpoint kept in the target (`copy:<name>`), so two copies
   * from different sources resume independently. Defaults to 'default'.
   */
  checkpointName?: string;
  /** Recount and checksum both sides after the copy. Defaults to true. */
  verify?: boolean;
  /** Called after every committed batch. */
  onBatch?: (progress: { copied: number; lastId: string }) => void;
}

export interface CopyStoreResult {
  specs: number;
  /** Events read from the source in this run (already-present ones included). */
  events: number;
  /** Events the target did not have yet. */
  inserted: number;
  streams: number;
  /** The event id this run resumed after, or null for a fresh copy. */
  resumedAfter: string | null;
  verification?: {
    source: StoreDigest;
    target: StoreDigest;
    matches: boolean;
  };
}

export interface StoreDigest {
  count: number;
  checksum: string;
}

export async function copyStore(
  source: EventStore,
  target: EventStore,
  options: CopyStoreOptions = {},
): Promise<CopyStoreResult> {
  const batchSize = Math.min(1000, Math.max(1, Math.trunc(options.batchSize ?? DEFAULT_COPY_BATCH_SIZE)));
  const checkpointKey = `${COPY_CHECKPOINT_PREFIX}${options.checkpointName ?? 'default'}`;

  // Specs first, so a target with the typed field index decodes every event
  // it inserts rather than needing a backfill afterwards.
  const specs = await source.listContractSpecs();
  for (const summary of specs) {
    const record = await source.getContractSpec(summary.contractId);
    if (record) await target.saveContractSpec(record);
  }

  const checkpoint = await target.loadStreamState(checkpointKey);
  const resumedAfter = checkpoint?.cursor ? checkpoint.cursor : null;
  let cursor: string | undefined = resumedAfter ?? undefined;
  let events = 0;
  let inserted = 0;
  for (;;) {
    const page = await source.queryEvents({ order: 'asc', limit: batchSize, cursor, skipTotal: true, includeHidden: true });
    if (page.events.length === 0) break;
    inserted += await target.insertDecoded(page.events);
    events += page.events.length;
    const last = page.events.at(-1)!;
    await target.saveStreamState({
      key: checkpointKey,
      cursor: last.id,
      ledger: last.ledger,
      updatedAt: new Date().toISOString(),
    });
    options.onBatch?.({ copied: events, lastId: last.id });
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }

  // Indexer cursors last: once they exist, an indexer pointed at the target
  // resumes from where the source's indexer stopped.
  const streams = (await source.listStreamStates()).filter((s) => !s.key.startsWith(COPY_CHECKPOINT_PREFIX));
  for (const state of streams) await target.saveStreamState(state);

  const result: CopyStoreResult = { specs: specs.length, events, inserted, streams: streams.length, resumedAfter };
  if (options.verify !== false) {
    const [sourceDigest, targetDigest] = await Promise.all([
      digestStore(source, batchSize),
      digestStore(target, batchSize),
    ]);
    result.verification = {
      source: sourceDigest,
      target: targetDigest,
      matches: sourceDigest.count === targetDigest.count && sourceDigest.checksum === targetDigest.checksum,
    };
  }
  return result;
}

/**
 * Row count plus a SHA-256 over every event's raw XDR in id order (the same
 * per-event encoding as the #395 batch checksum), independent of backend.
 */
export async function digestStore(store: EventStore, batchSize = DEFAULT_COPY_BATCH_SIZE): Promise<StoreDigest> {
  const hash = createHash('sha256');
  let count = 0;
  let cursor: string | undefined;
  for (;;) {
    const page = await store.queryEvents({ order: 'asc', limit: batchSize, cursor, skipTotal: true, includeHidden: true });
    for (const event of page.events as LensEvent[]) hash.update(batchChecksum([event]));
    count += page.events.length;
    if (!page.nextCursor || page.events.length === 0) break;
    cursor = page.nextCursor;
  }
  return { count, checksum: hash.digest('hex') };
}
