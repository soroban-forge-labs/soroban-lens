import createClient, { type ClientOptions } from 'openapi-fetch';
import type { components, operations, paths } from './schema.js';

export type { paths, components, operations } from './schema.js';

export type LensEvent = components['schemas']['Event'];
export type EventPage = components['schemas']['EventPage'];
export type ContractSummary = components['schemas']['ContractSummary'];

export type EventsFilter = Omit<
  NonNullable<operations['listEvents']['parameters']['query']>,
  'ids' | 'format'
>;

export type ContractEventsFilter = Omit<
  NonNullable<operations['listContractEvents']['parameters']['query']>,
  'format'
>;

export type ContractsFilter = NonNullable<
  operations['listContracts']['parameters']['query']
>;

export interface LensIterateOptions {
  /** Optional `AbortSignal` to cancel pagination and any in-flight request. */
  signal?: AbortSignal;
  /** Optional page size sent as `limit` on each request, capped by any remaining total `limit`. */
  pageSize?: number;
}

export class LensApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly response: Response;

  constructor(status: number, body: unknown, response: Response) {
    const apiMessage =
      typeof body === 'object' &&
      body !== null &&
      'error' in body &&
      typeof (body as { error?: { message?: unknown } }).error?.message === 'string'
        ? (body as { error: { message: string } }).error.message
        : response.statusText || `Request failed with status ${status}`;
    super(apiMessage);
    this.name = 'LensApiError';
    this.status = status;
    this.body = body;
    this.response = response;
  }
}

export type LensClient = ReturnType<typeof createLensClient>;

/**
 * Options for {@link createLensClient}.
 *
 * Extends the underlying `openapi-fetch` options with resilience controls:
 * a client-wide default timeout, and configurable retries for idempotent
 * GET requests.
 */
export interface LensClientOptions extends Omit<ClientOptions, 'baseUrl'> {
  /**
   * Default request timeout in milliseconds applied to every method that does
   * not pass its own `signal`. `0` (or `undefined`) disables the timeout.
   */
  timeout?: number;
  /**
   * Retry policy for idempotent GET requests. Pass `false` to disable retries
   * entirely, or an object to tune the behaviour.
   */
  retry?: false | LensRetryOptions;
}

export interface LensRetryOptions {
  /** Maximum number of retries after the initial attempt. Defaults to `2`. */
  retries?: number;
  /** Base backoff in milliseconds, doubled on each attempt. Defaults to `250`. */
  backoff?: number;
  /** Upper bound for a single backoff delay in milliseconds. Defaults to `10_000`. */
  maxBackoff?: number;
}

const DEFAULT_RETRIES = 2;
const DEFAULT_BACKOFF = 250;
const DEFAULT_MAX_BACKOFF = 10_000;

function resolveRetry(retry: LensClientOptions['retry']): Required<LensRetryOptions> | null {
  if (retry === false) return null;
  return {
    retries: retry?.retries ?? DEFAULT_RETRIES,
    backoff: retry?.backoff ?? DEFAULT_BACKOFF,
    maxBackoff: retry?.maxBackoff ?? DEFAULT_MAX_BACKOFF,
  };
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return null;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const DEFAULT_PAGE_SIZE = 50;

interface CursorPage<TItem> {
  items: TItem[];
  nextCursor: string | null;
}

async function* paginate<TItem>(
  fetchPage: (cursor: string | undefined, requestLimit: number | undefined) => Promise<CursorPage<TItem> | null>,
  totalLimit: number | undefined,
  pageSize: number | undefined,
  initialCursor: string | undefined,
  signal: AbortSignal | undefined,
): AsyncGenerator<TItem, void, undefined> {
  if (totalLimit !== undefined) {
    if (!Number.isInteger(totalLimit) || totalLimit < 0) {
      throw new RangeError(`limit must be a non-negative integer, got ${totalLimit}`);
    }
    if (totalLimit === 0) return;
  }
  if (pageSize !== undefined && (!Number.isInteger(pageSize) || pageSize < 1)) {
    throw new RangeError(`pageSize must be a positive integer, got ${pageSize}`);
  }

  let remaining = totalLimit ?? Number.POSITIVE_INFINITY;
  let cursor = initialCursor;
  const seenCursors = new Set<string>();
  if (cursor !== undefined) seenCursors.add(cursor);

  while (remaining > 0) {
    signal?.throwIfAborted();
    let requestLimit: number | undefined;
    if (pageSize !== undefined) {
      requestLimit = Math.min(remaining, pageSize);
    } else if (Number.isFinite(remaining) && remaining < DEFAULT_PAGE_SIZE) {
      requestLimit = remaining;
    }

    const page = await fetchPage(cursor, requestLimit);
    if (!page) return;

    for (const item of page.items) {
      yield item;
      remaining -= 1;
      if (remaining <= 0) return;
    }

    if (!page.nextCursor || seenCursors.has(page.nextCursor)) {
      return;
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

function assertPageData<T extends object>(
  data: T | string | undefined,
  error: unknown,
  response: Response,
): T | null {
  if (response.status === 304) return null;
  if (error !== undefined) throw new LensApiError(response.status, error, response);
  if (!data || typeof data !== 'object') return null;
  return data;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 503;
}

/**
 * A typed client for the soroban-lens query API.
 *
 * Paths, parameters and response bodies are all derived from
 * `packages/api/openapi.json` at build time, so a change to the spec that this
 * wrapper no longer fits fails the build instead of shipping a stale client.
 *
 * Every method accepts an optional `signal` for cancellation. A client-wide
 * `timeout` applies when no `signal` is supplied, and idempotent GET requests
 * are retried on network errors, `429` and `503`, honouring `Retry-After`.
 *
 * @example
 * ```ts
 * const lens = createLensClient('http://localhost:8080', { timeout: 5_000 });
 * const { data } = await lens.GET('/contracts/{contractId}/events', {
 *   params: { path: { contractId }, query: { limit: 50 } },
 * });
 * ```
 */
export function createLensClient(baseUrl: string, options: LensClientOptions = {}) {
  const { timeout, retry, ...rest } = options;
  const retryPolicy = resolveRetry(retry);

  const client = createClient<paths>({ ...rest, baseUrl });

  const originalFetch = client.GET;
  void originalFetch;

  const fetchImpl = (input: Request): Promise<Response> => {
    const signal = input.signal;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const onAbort = () => controller.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    if (timeout && timeout > 0) {
      timer = setTimeout(() => controller.abort(new DOMException('Timeout', 'TimeoutError')), timeout);
    }

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    const attempt = async (remaining: number): Promise<Response> => {
      try {
        const response = await fetch(input, { signal: controller.signal });
        if (remaining > 0 && isRetryableStatus(response.status)) {
          const retryAfter = parseRetryAfter(response.headers.get('Retry-After'));
          const delay = retryAfter ?? Math.min(retryPolicy!.backoff * 2 ** (retryPolicy!.retries - remaining), retryPolicy!.maxBackoff);
          await sleep(delay, controller.signal);
          return attempt(remaining - 1);
        }
        return response;
      } catch (error) {
        if (remaining > 0 && !controller.signal.aborted) {
          const delay = Math.min(retryPolicy!.backoff * 2 ** (retryPolicy!.retries - remaining), retryPolicy!.maxBackoff);
          await sleep(delay, controller.signal);
          return attempt(remaining - 1);
        }
        throw error;
      }
    };

    const maxRetries = retryPolicy?.retries ?? 0;
    return attempt(maxRetries).finally(cleanup);
  };

  const apiClient = createClient<paths>({ ...rest, baseUrl, fetch: fetchImpl });

  return Object.assign(apiClient, {
    /**
     * Iterate over every event matching `filter` across all cursor pages.
     *
     * Follows `nextCursor` (or `prevCursor` when `direction === 'backward'`)
     * until the end, or until `filter.limit` total events have been yielded.
     * Breaking out of `for await` stops immediately without fetching further pages.
     */
    iterateEvents(
      filter: EventsFilter = {},
      iterateOptions: LensIterateOptions = {},
    ): AsyncIterable<LensEvent> {
      const { limit: totalLimit, cursor: initialCursor, ...restFilter } = filter;
      const { signal, pageSize } = iterateOptions;

      return paginate(
        async (cursor, requestLimit) => {
          const query: NonNullable<operations['listEvents']['parameters']['query']> = {
            ...restFilter,
            ...(cursor !== undefined ? { cursor } : {}),
            ...(requestLimit !== undefined ? { limit: requestLimit } : {}),
          };
          const { data, error, response } = await apiClient.GET('/events', {
            params: { query },
            headers: { Accept: 'application/json' },
            ...(signal ? { signal } : {}),
          });
          const page = assertPageData(data, error, response);
          if (!page || !('nextCursor' in page)) return null;
          return {
            items: page.events,
            nextCursor: restFilter.direction === 'backward' ? page.prevCursor : page.nextCursor,
          };
        },
        totalLimit,
        pageSize,
        initialCursor,
        signal,
      );
    },

    /**
     * Iterate over every event emitted by `contractId` matching `filter` across
     * all cursor pages.
     */
    iterateContractEvents(
      contractId: string,
      filter: ContractEventsFilter = {},
      iterateOptions: LensIterateOptions = {},
    ): AsyncIterable<LensEvent> {
      const { limit: totalLimit, cursor: initialCursor, ...restFilter } = filter;
      const { signal, pageSize } = iterateOptions;

      return paginate(
        async (cursor, requestLimit) => {
          const query: NonNullable<operations['listContractEvents']['parameters']['query']> = {
            ...restFilter,
            ...(cursor !== undefined ? { cursor } : {}),
            ...(requestLimit !== undefined ? { limit: requestLimit } : {}),
          };
          const { data, error, response } = await apiClient.GET('/contracts/{contractId}/events', {
            params: { path: { contractId }, query },
            headers: { Accept: 'application/json' },
            ...(signal ? { signal } : {}),
          });
          const page = assertPageData(data, error, response);
          if (!page) return null;
          return {
            items: page.events,
            nextCursor: restFilter.direction === 'backward' ? page.prevCursor : page.nextCursor,
          };
        },
        totalLimit,
        pageSize,
        initialCursor,
        signal,
      );
    },

    /**
     * Iterate over every indexed contract summary across all cursor pages.
     */
    iterateContracts(
      filter: ContractsFilter = {},
      iterateOptions: LensIterateOptions = {},
    ): AsyncIterable<ContractSummary> {
      const { limit: totalLimit, cursor: initialCursor } = filter;
      const { signal, pageSize } = iterateOptions;

      return paginate(
        async (cursor, requestLimit) => {
          const query: NonNullable<operations['listContracts']['parameters']['query']> = {
            ...(cursor !== undefined ? { cursor } : {}),
            ...(requestLimit !== undefined ? { limit: requestLimit } : {}),
          };
          const { data, error, response } = await apiClient.GET('/contracts', {
            params: { query },
            ...(signal ? { signal } : {}),
          });
          const page = assertPageData(data, error, response);
          if (!page) return null;
          return {
            items: page.contracts,
            nextCursor: page.nextCursor,
          };
        },
        totalLimit,
        pageSize,
        initialCursor,
        signal,
      );
    },
  });
}
