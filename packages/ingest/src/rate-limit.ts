/**
 * Shared requests-per-second limit for one RPC provider (#348).
 *
 * Every stream polls through the same client, so one bucket in front of it
 * caps the total request rate no matter how many contracts are indexed.
 * Without it each stream paced itself alone and adding contracts multiplied
 * the load on the provider. A caller that finds the bucket empty waits for a
 * token; it never fails because of the limit.
 */
export interface TokenBucketOptions {
  /** Sustained rate. Must be a positive, finite number. */
  ratePerSecond: number;
  /**
   * Tokens the bucket can hold, i.e. requests allowed back to back after a
   * quiet spell. Defaults to 1, which spaces requests evenly so no one-second
   * window ever holds more than `ratePerSecond` of them.
   */
  burst?: number;
  /** Milliseconds clock; injectable for tests. */
  now?: () => number;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class TokenBucket {
  readonly ratePerSecond: number;
  readonly burst: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  #tokens: number;
  #refilledAt: number;
  /** Waiters are served in arrival order, so no stream is starved. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: TokenBucketOptions) {
    assertRate(options.ratePerSecond);
    const burst = options.burst ?? 1;
    if (!Number.isInteger(burst) || burst < 1) {
      throw new RangeError(`burst must be a positive integer, got ${burst}`);
    }
    this.ratePerSecond = options.ratePerSecond;
    this.burst = burst;
    this.#now = options.now ?? (() => performance.now());
    this.#sleep = options.sleep ?? defaultSleep;
    this.#tokens = burst;
    this.#refilledAt = this.#now();
  }

  /**
   * Wait for a token. Resolves with how long the caller waited, in
   * milliseconds, counted from the call (time queued behind other callers
   * included).
   */
  take(): Promise<number> {
    const calledAt = this.#now();
    const turn = this.#queue.then(() => this.#acquire()).then(() => Math.max(0, this.#now() - calledAt));
    // A failed sleep must not wedge every later caller.
    this.#queue = turn.catch(() => undefined);
    return turn;
  }

  async #acquire(): Promise<void> {
    this.#refill();
    while (this.#tokens < 1) {
      await this.#sleep(((1 - this.#tokens) * 1000) / this.ratePerSecond);
      this.#refill();
    }
    this.#tokens -= 1;
  }

  #refill(): void {
    const now = this.#now();
    const elapsed = Math.max(0, now - this.#refilledAt);
    this.#tokens = Math.min(this.burst, this.#tokens + (elapsed * this.ratePerSecond) / 1000);
    this.#refilledAt = now;
  }
}

/** The limiter surface the RPC client uses; `TokenBucket` satisfies it. */
export interface RateLimiter {
  take(): Promise<number>;
}

/**
 * Parse a `maxRequestsPerSecond` setting from a flag or environment variable.
 * Empty or unset means no limit.
 */
export function parseMaxRequestsPerSecond(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  assertRate(value);
  return value;
}

function assertRate(value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`maxRequestsPerSecond must be a positive number, got ${value}`);
  }
}
