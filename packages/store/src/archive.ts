/**
 * #390: archive rows to compressed NDJSON before retention deletes them, and
 * load them back.
 *
 * Layout: `<dir>/<contractId>/<YYYY-MM>.ndjson.gz`, one `LensEvent` JSON per
 * line, month taken from the ledger close time (UTC). A later archive run for
 * the same contract and month appends a new gzip member to the same file;
 * gzip readers (including `zcat` and this module) read concatenated members
 * as one stream.
 *
 * Order of operations per batch: write and fsync the files, then delete the
 * rows. A crash in between leaves rows that are both archived and still in
 * the database; the next run archives them again, and import is idempotent on
 * the event id, so the duplicate lines are harmless.
 */
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createGunzip, gzipSync } from 'node:zlib';
import { resolvePruneFilter, type EventStore, type PruneFilter } from './store.js';
import type { EventQuery, LensEvent } from './types.js';

export interface ArchiveResult {
  archived: number;
  deleted: number;
  /** Every file written or appended to. */
  files: string[];
}

export interface ArchiveOptions {
  /** Rows per read/write/delete batch. Defaults to 1000. */
  batchSize?: number;
  /** Clock for `olderThanDays`, injectable for tests. */
  now?: () => number;
}

/** Contract ids are StrKeys, but never let one escape the archive directory. */
function safeSegment(contractId: string): string {
  return contractId.replace(/[^A-Za-z0-9_-]/g, '_');
}

export function archiveFileFor(dir: string, event: Pick<LensEvent, 'contractId' | 'ledgerClosedAt'>): string {
  const month = event.ledgerClosedAt.slice(0, 7); // YYYY-MM
  return join(dir, safeSegment(event.contractId), `${month}.ndjson.gz`);
}

/**
 * Write every event matching `filter` (the same filter `prune` takes) to
 * `dir`, then delete it from the store. Hidden contracts are included.
 */
export async function archiveAndPrune(
  store: EventStore,
  dir: string,
  filter: PruneFilter,
  options: ArchiveOptions = {},
): Promise<ArchiveResult> {
  const resolved = resolvePruneFilter(filter, (options.now ?? Date.now)());
  const batchSize = Math.min(1000, Math.max(1, options.batchSize ?? 1000));
  const query: EventQuery = {
    order: 'asc',
    limit: batchSize,
    skipTotal: true,
    includeHidden: true,
    ...(resolved.contractId !== undefined ? { contractId: resolved.contractId } : {}),
    ...(resolved.beforeLedger !== undefined ? { toLedger: resolved.beforeLedger - 1 } : {}),
    ...(resolved.beforeClosedAtUnix !== undefined ? { toTime: Math.ceil(resolved.beforeClosedAtUnix) - 1 } : {}),
  };
  const files = new Set<string>();
  let archived = 0;
  let deleted = 0;
  for (;;) {
    // Always the first page: the previous batch was deleted, so the next
    // matching rows are now at the front.
    const page = await store.queryEvents(query);
    if (page.events.length === 0) break;
    const groups = new Map<string, string[]>();
    for (const event of page.events) {
      const file = archiveFileFor(dir, event);
      const lines = groups.get(file) ?? [];
      lines.push(JSON.stringify(event));
      groups.set(file, lines);
    }
    for (const [file, lines] of groups) {
      await mkdir(join(file, '..'), { recursive: true });
      const handle = await open(file, 'a');
      try {
        await handle.write(gzipSync(`${lines.join('\n')}\n`));
        await handle.sync();
      } finally {
        await handle.close();
      }
      files.add(file);
    }
    archived += page.events.length;
    deleted += await store.deleteEvents(page.events.map((e) => e.id));
    if (page.events.length < batchSize) break;
  }
  return { archived, deleted, files: [...files].sort() };
}

/** Every `*.ndjson.gz` under `path` (a file or a directory, recursively), sorted. */
export async function listArchiveFiles(path: string): Promise<string[]> {
  const info = await stat(path);
  if (info.isFile()) return [path];
  const out: string[] = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const full = join(path, entry.name);
    if (entry.isDirectory()) out.push(...(await listArchiveFiles(full)));
    else if (entry.name.endsWith('.ndjson.gz')) out.push(full);
  }
  return out.sort();
}

/**
 * Load archived events back into `store`. Idempotent on the event id, so a
 * file can be imported twice, or after a partial import, safely.
 * @returns rows read and rows actually inserted.
 */
export async function importArchive(
  store: EventStore,
  path: string,
  options: { batchSize?: number } = {},
): Promise<{ read: number; inserted: number; files: number }> {
  const batchSize = Math.max(1, options.batchSize ?? 500);
  const files = await listArchiveFiles(path);
  let read = 0;
  let inserted = 0;
  for (const file of files) {
    const lines = createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
    let batch: LensEvent[] = [];
    for await (const line of lines) {
      if (line.trim() === '') continue;
      batch.push(JSON.parse(line) as LensEvent);
      if (batch.length >= batchSize) {
        read += batch.length;
        inserted += await store.insertDecoded(batch);
        batch = [];
      }
    }
    if (batch.length > 0) {
      read += batch.length;
      inserted += await store.insertDecoded(batch);
    }
  }
  return { read, inserted, files: files.length };
}
