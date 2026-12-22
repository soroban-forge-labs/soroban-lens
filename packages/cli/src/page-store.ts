/**
 * How `lens index` stores a page: as the poller's page handler (#364), so a
 * failed write is retried from the page's starting cursor instead of ending
 * the run, and, when `LENS_TX_SOURCES` is on, with each new transaction's
 * source account looked up and kept alongside (#358).
 */
import {
  TransactionSourceResolver,
  rpcTransactionFetcher,
  type EventBatch,
  type IngestMetrics,
  type PageRetryOptions,
  type RetryOptions,
} from '@soroban-lens/ingest';
import type { EventStore, TransactionSource } from '@soroban-lens/store';

export interface PageStoreOptions {
  store: EventStore;
  /** Look up and record transaction source accounts. Off unless given. */
  txSources?: TransactionSourceResolver;
  log?: (message: string) => void;
}

export class PageStore {
  readonly #store: EventStore;
  readonly #txSources: TransactionSourceResolver | undefined;
  readonly #log: (message: string) => void;
  /** Rows the last page added, for the indexer's progress line. */
  lastAdded = 0;

  constructor(options: PageStoreOptions) {
    this.#store = options.store;
    this.#txSources = options.txSources;
    this.#log = options.log ?? (() => {});
  }

  /** The poller's `processPage`: throws when the page could not be stored, which retries it. */
  readonly handle = async (batch: EventBatch): Promise<void> => {
    this.lastAdded = await this.#store.insertEvents(batch.events);
    if (this.#txSources) await this.#recordSources(batch, this.#txSources);
  };

  /**
   * Sources are best-effort: a lookup or write that fails is logged and the
   * page still counts as stored, so the extra RPC never holds indexing up.
   * Hashes already recorded (a replayed page, a restart) are not looked up again.
   */
  async #recordSources(batch: EventBatch, resolver: TransactionSourceResolver): Promise<void> {
    const store = this.#store;
    if (!store.saveTransactionSources || !store.getTransactionSources) return;
    try {
      const hashes = [...new Set(batch.events.map((e) => e.txHash))];
      const known = await store.getTransactionSources(hashes);
      const found = await resolver.resolve(hashes.filter((h) => !known.has(h)));
      const rows: TransactionSource[] = [...found].map(([txHash, info]) => ({ txHash, ...info }));
      await store.saveTransactionSources(rows);
      const missing = hashes.length - known.size - found.size;
      if (missing > 0) this.#log(`transaction sources: ${missing} transaction(s) no longer on the RPC node`);
    } catch (error) {
      this.#log(`transaction sources skipped for this page: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

const ON = new Set(['1', 'true', 'yes', 'on']);
const OFF = new Set(['', '0', 'false', 'no', 'off']);

/** `LENS_TX_SOURCES`: off by default, since it costs a `getTransaction` per new transaction. */
export function txSourcesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env.LENS_TX_SOURCES ?? '').trim().toLowerCase();
  if (ON.has(value)) return true;
  if (OFF.has(value)) return false;
  throw new Error(`LENS_TX_SOURCES must be true or false, got "${env.LENS_TX_SOURCES}"`);
}

/** `LENS_PAGE_RETRIES`: how often one failed page is fetched and stored again (#364). */
export function pageRetryFromEnv(env: NodeJS.ProcessEnv = process.env): PageRetryOptions {
  const raw = env.LENS_PAGE_RETRIES?.trim();
  if (raw === undefined || raw === '') return {};
  const retries = Number(raw);
  if (!Number.isSafeInteger(retries) || retries < 0) {
    throw new Error(`LENS_PAGE_RETRIES must be a non-negative integer, got "${env.LENS_PAGE_RETRIES}"`);
  }
  return { retries };
}

/** The page store `lens index` uses, configured from the environment. */
export function pageStoreFromEnv(options: {
  store: EventStore;
  rpcUrl: string;
  headers: Record<string, string>;
  retry: RetryOptions;
  metrics?: IngestMetrics;
  log?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
}): PageStore {
  const env = options.env ?? process.env;
  const txSources = txSourcesEnabled(env)
    ? new TransactionSourceResolver({
        fetch: rpcTransactionFetcher({
          rpcUrl: options.rpcUrl,
          ...(Object.keys(options.headers).length > 0 ? { headers: options.headers } : {}),
          retry: options.retry,
        }),
        onLookup: () => options.metrics?.txSourceLookup(),
      })
    : undefined;
  if (txSources) options.log?.('recording transaction source accounts (LENS_TX_SOURCES): one getTransaction per new transaction');
  return new PageStore({ store: options.store, ...(txSources ? { txSources } : {}), ...(options.log ? { log: options.log } : {}) });
}
