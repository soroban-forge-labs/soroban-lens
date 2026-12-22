/**
 * The source account of each event's transaction (#358).
 *
 * `getEvents` says which transaction emitted an event but not who sent it, and
 * "events triggered by account G…" is one of the first things people ask for.
 * `getTransaction` has the envelope, and the envelope has the source. That is
 * one extra RPC call per transaction, so this is off by default: each new hash
 * is looked up once, a few at a time, and remembered.
 */
import { MuxedAccount, StrKey, TransactionBuilder, rpc } from '@stellar/stellar-sdk';
import { withRetry, type RetryOptions } from './retry.js';

/** The parts of a raw `getTransaction` response this module reads. */
export interface RawTransactionResponse {
  /** `SUCCESS`, `FAILED` or `NOT_FOUND`. */
  status: string;
  ledger?: number;
  /** Base64 `TransactionEnvelope`; absent when the node does not have the transaction. */
  envelopeXdr?: string;
}

/** Looks up one transaction by hash, as `getTransaction` does. */
export type TransactionFetcher = (txHash: string) => Promise<RawTransactionResponse>;

export interface TransactionSourceInfo {
  /** The account that submitted the transaction, as a `G…` address. */
  sourceAccount: string;
  ledger: number;
}

// The envelope's source does not depend on the network: the passphrase only
// feeds the transaction hash, which is never computed here.
const ANY_PASSPHRASE = 'soroban-lens: source account only';

/**
 * The account that sent the transaction in `envelopeXdr`. For a fee bump this
 * is the inner transaction's source (who acted), not the fee payer. A muxed
 * source is reported as its base `G…` account, so one account's events are
 * found together whichever muxed id it used.
 */
export function sourceAccountOf(envelopeXdr: string): string {
  const tx = TransactionBuilder.fromXDR(envelopeXdr, ANY_PASSPHRASE);
  const source = 'innerTransaction' in tx ? tx.innerTransaction.source : tx.source;
  return StrKey.isValidMed25519PublicKey(source)
    ? MuxedAccount.fromAddress(source, '0').baseAccount().accountId()
    : source;
}

export interface TransactionSourceResolverOptions {
  fetch: TransactionFetcher;
  /** `getTransaction` calls in flight at once. Default 4. */
  concurrency?: number;
  /** Sources remembered, newest kept. Default 10,000. */
  cacheSize?: number;
  /** Called once per `getTransaction` call, to count the extra RPC load. */
  onLookup?: () => void;
}

export const DEFAULT_TX_SOURCE_CONCURRENCY = 4;
export const DEFAULT_TX_SOURCE_CACHE_SIZE = 10_000;

/**
 * Resolves transaction hashes to source accounts: each hash is looked up at
 * most once while it is cached, and a page's hashes are fetched together, a
 * few at a time. A transaction the node no longer has (`NOT_FOUND`) is left out
 * rather than failing the page.
 */
export class TransactionSourceResolver {
  readonly #fetch: TransactionFetcher;
  readonly #concurrency: number;
  readonly #cacheSize: number;
  readonly #onLookup: (() => void) | undefined;
  readonly #cache = new Map<string, TransactionSourceInfo>();
  #lookups = 0;

  constructor(options: TransactionSourceResolverOptions) {
    this.#fetch = options.fetch;
    this.#concurrency = positiveInteger('concurrency', options.concurrency ?? DEFAULT_TX_SOURCE_CONCURRENCY);
    this.#cacheSize = positiveInteger('cacheSize', options.cacheSize ?? DEFAULT_TX_SOURCE_CACHE_SIZE);
    this.#onLookup = options.onLookup;
  }

  /** `getTransaction` calls made so far. */
  get lookups(): number {
    return this.#lookups;
  }

  /** The source of every hash the node still has, keyed by hash. */
  async resolve(txHashes: Iterable<string>): Promise<Map<string, TransactionSourceInfo>> {
    const found = new Map<string, TransactionSourceInfo>();
    const missing: string[] = [];
    for (const hash of new Set(txHashes)) {
      const cached = this.#cache.get(hash);
      if (cached) {
        found.set(hash, cached);
      } else {
        missing.push(hash);
      }
    }
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < missing.length) {
        const hash = missing[next++]!;
        this.#lookups++;
        this.#onLookup?.();
        const response = await this.#fetch(hash);
        if (!response.envelopeXdr || response.status === 'NOT_FOUND') continue;
        const info = { sourceAccount: sourceAccountOf(response.envelopeXdr), ledger: response.ledger ?? 0 };
        found.set(hash, info);
        this.#remember(hash, info);
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.#concurrency, missing.length) }, worker));
    return found;
  }

  #remember(hash: string, info: TransactionSourceInfo): void {
    this.#cache.set(hash, info);
    if (this.#cache.size > this.#cacheSize) {
      const oldest = this.#cache.keys().next();
      if (!oldest.done) this.#cache.delete(oldest.value);
    }
  }
}

export interface RpcTransactionFetcherOptions {
  rpcUrl: string;
  headers?: Record<string, string>;
  retry?: RetryOptions;
  timeoutSeconds?: number;
}

/** `getTransaction` over JSON-RPC, raw (base64 envelope), with the usual retries. */
export function rpcTransactionFetcher(options: RpcTransactionFetcherOptions): TransactionFetcher {
  const server = new rpc.Server(options.rpcUrl, {
    allowHttp: options.rpcUrl.startsWith('http://'),
    timeout: (options.timeoutSeconds ?? 30) * 1000,
    ...(options.headers ? { headers: options.headers } : {}),
  });
  return async (txHash) => {
    const raw = await withRetry(() => server._getTransaction(txHash), options.retry ?? {});
    return {
      status: String(raw.status),
      ...(typeof raw.ledger === 'number' ? { ledger: raw.ledger } : {}),
      ...('envelopeXdr' in raw && typeof raw.envelopeXdr === 'string' ? { envelopeXdr: raw.envelopeXdr } : {}),
    };
  };
}

function positiveInteger(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer, got ${value}`);
  return value;
}
