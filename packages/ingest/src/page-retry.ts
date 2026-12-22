/**
 * Retry one failed page without restarting the stream (#364).
 *
 * A decode or store error halfway through a page used to escape the poller's
 * generator, so the only way on was the whole startup path again: re-reading
 * every cursor, the network check, the retention probe. With a page handler,
 * the poller keeps the page's starting cursor until the handler succeeds; on
 * a failure it backs off and fetches the same page again, and only gives up,
 * as before, once the retries are spent.
 */
import { backoffDelay } from './retry.js';
import type { EventBatch } from './types.js';

/** Stores (or otherwise processes) one page. Throwing asks for the page again. */
export type PageHandler = (batch: EventBatch) => Promise<void>;

export interface PageRetryOptions {
  /** Retries of one page after its first failure. Default 5; 0 fails at once. */
  retries?: number;
  /** First backoff. Default 500 ms. */
  baseDelayMs?: number;
  /** Longest backoff. Default 30 s. */
  maxDelayMs?: number;
}

export const DEFAULT_PAGE_RETRIES = 5;

interface PageRetryDeps {
  sleep: (ms: number) => Promise<void>;
  log: (message: string) => void;
  onRetry?: () => void;
}

/** Runs the page handler for the poller and decides whether to fetch the page again. */
export class PageRetry {
  readonly #handler: PageHandler;
  readonly #retries: number;
  readonly #baseDelayMs: number;
  readonly #maxDelayMs: number;
  readonly #deps: PageRetryDeps;
  #failures = 0;

  constructor(handler: PageHandler, options: PageRetryOptions, deps: PageRetryDeps) {
    const retries = options.retries ?? DEFAULT_PAGE_RETRIES;
    if (!Number.isSafeInteger(retries) || retries < 0) {
      throw new RangeError(`page retries must be a non-negative integer, got ${retries}`);
    }
    this.#handler = handler;
    this.#retries = retries;
    this.#baseDelayMs = options.baseDelayMs ?? 500;
    this.#maxDelayMs = options.maxDelayMs ?? 30_000;
    this.#deps = deps;
  }

  /**
   * `true` when the page was handled, `false` when it should be fetched again
   * from its starting cursor (after the backoff, already waited here). Throws
   * the handler's error once the retries are used up.
   */
  async handle(batch: EventBatch, firstLedger: number): Promise<boolean> {
    try {
      await this.#handler(batch);
      this.#failures = 0;
      return true;
    } catch (error) {
      this.#failures++;
      const message = error instanceof Error ? error.message : String(error);
      if (this.#failures > this.#retries) {
        this.#failures = 0;
        throw error;
      }
      const delay = backoffDelay(this.#failures, {
        baseDelayMs: this.#baseDelayMs,
        maxDelayMs: this.#maxDelayMs,
      });
      this.#deps.onRetry?.();
      this.#deps.log(
        `page from ledger ${firstLedger} failed (${message}); ` +
          `retry ${this.#failures}/${this.#retries} from the same cursor in ${delay}ms`,
      );
      await this.#deps.sleep(delay);
      return false;
    }
  }
}
