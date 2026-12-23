import { readFileSync } from 'node:fs';
import { rpc } from '@stellar/stellar-sdk';
import { Agent, ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';
import type { EventBatch, EventFilter, EventType, RawEvent, RetentionState } from './types.js';
import { withRetry, type RetryOptions } from './retry.js';
import { describeOrderViolations, findOrderViolations, rpcHost } from './page-order.js';
import type { IngestMetrics } from './metrics.js';
import { measureClockSkew, type ClockSkew } from './clock-skew.js';
import { TokenBucket, type RateLimiter } from './rate-limit.js';

/** Default per-request timeout in milliseconds. 0 disables. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Alias of {@link DEFAULT_REQUEST_TIMEOUT_MS}. */
export const DEFAULT_RPC_REQUEST_TIMEOUT_MS = DEFAULT_REQUEST_TIMEOUT_MS;

export interface RpcClientOptions {
  rpcUrl: string;
  /** Required for plain-http endpoints such as a local quickstart node. */
  allowHttp?: boolean;
  /** Per-request timeout in seconds, passed through to the SDK. 0 disables. */
  timeoutSeconds?: number;
  /**
   * Called when a `getEvents` page's ledgers or close times go backwards
   * (#354). The page is still returned: the warning and the
   * `lens_ledger_order_violations_total` counter are how it is noticed.
   */
  onWarning?: (message: string) => void;
  /**
   * Per-request timeout in milliseconds, enforced with an `AbortSignal` and
   * counted as a retryable error. Defaults to `DEFAULT_REQUEST_TIMEOUT_MS`
   * (30_000 ms). 0 disables.
   */
  requestTimeoutMs?: number;
  /**
   * Path to a PEM file containing a custom CA certificate for the RPC node
   * (e.g. a self-hosted node behind an internal CA). When unset, Node's default
   * trust store is used, which already honours `NODE_EXTRA_CA_CERTS`.
   */
  caFile?: string;
  headers?: Record<string, string>;
  retry?: RetryOptions;
  metrics?: IngestMetrics;
  /**
   * Cap on requests per second to this endpoint, shared by every stream that
   * polls through this client (#348). Retries count too: they are requests
   * the provider sees. Requests over the limit wait; none fail because of it.
   */
  maxRequestsPerSecond?: number;
  /** A limiter to share instead of building one from `maxRequestsPerSecond`. */
  rateLimiter?: RateLimiter;
}

/** Case-insensitive lookup of a proxy-related environment variable. */
function readEnv(name: string): string | undefined {
  const direct = process.env[name];
  if (direct !== undefined && direct !== '') return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toLowerCase() === lower && value !== undefined && value !== '') return value;
  }
  return undefined;
}

/** True when `host` matches one of the comma-separated `NO_PROXY` entries. */
function matchesNoProxy(host: string, noProxy: string | undefined): boolean {
  if (!noProxy) return false;
  const hostname = host.toLowerCase();
  for (const rawEntry of noProxy.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (entry === '') continue;
    if (entry === '*') return true;
    // Strip an optional leading dot and any :port suffix.
    const withoutPort = entry.replace(/:\d+$/, '');
    const suffix = withoutPort.startsWith('.') ? withoutPort.slice(1) : withoutPort;
    if (hostname === suffix || hostname.endsWith(`.${suffix}`)) return true;
  }
  return false;
}

/** Resolve the proxy URL for a target URL, honouring `NO_PROXY`. */
function resolveProxyUrl(targetUrl: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return undefined;
  }
  if (matchesNoProxy(parsed.hostname, readEnv('NO_PROXY'))) return undefined;
  if (parsed.protocol === 'https:') {
    return readEnv('HTTPS_PROXY') ?? readEnv('HTTP_PROXY');
  }
  return readEnv('HTTP_PROXY') ?? readEnv('HTTPS_PROXY');
}

/** Build the undici dispatcher for the RPC client, or undefined for defaults. */
function buildDispatcher(rpcUrl: string, caFile: string | undefined): Dispatcher | undefined {
  const proxyUrl = resolveProxyUrl(rpcUrl);
  const ca = caFile ? readFileSync(caFile, 'utf8') : undefined;
  if (proxyUrl) {
    return new ProxyAgent({
      uri: proxyUrl,
      ...(ca ? { requestTls: { ca } } : {}),
    });
  }
  if (ca) {
    return new Agent({ connect: { ca } });
  }
  return undefined;
}

/** Error raised when a single RPC request exceeds `requestTimeoutMs`. */
export class RpcRequestTimeoutError extends Error {
  readonly code = 'ETIMEDOUT';
  constructor(timeoutMs: number) {
    super(`RPC request timed out after ${timeoutMs}ms`);
    this.name = 'RpcRequestTimeoutError';
  }
}

export interface GetEventsArgs {
  filters: EventFilter[];
  /** Mutually exclusive with `cursor` — the RPC rejects requests carrying both. */
  startLedger?: number;
  endLedger?: number;
  cursor?: string;
  limit?: number;
}

/** RPC page size ceiling, hardcoded in stellar-rpc for performance reasons. */
export const MAX_PAGE_SIZE = 10_000;
/** Each `getEvents` filter accepts at most 5 contract ids and 5 topic filters. */
export const MAX_CONTRACT_IDS_PER_FILTER = 5;

/**
 * The narrow read surface the poller depends on.
 *
 * `LensRpcClient` and `FailoverRpcClient` both satisfy it structurally, and so
 * does `RecordedRpcClient` (#143). Keeping the poller typed against this rather
 * than the full `LensRpcClient` means the recorder/replay pair drops into
 * tests without casts.
 */
export interface RpcReadClient {
  readonly rpcUrl: string;
  getNetwork(): Promise<rpc.Api.GetNetworkResponse>;
  retention(): Promise<RetentionState>;
  /** Protocol version (#384). Optional: a client without it skips the version check. */
  getVersionInfo?(): Promise<ProtocolVersionInfo>;
  getEvents(args: GetEventsArgs): Promise<EventBatch>;
}

/** Protocol version reported by the node, as surfaced on `/status` (#384). */
export interface ProtocolVersionInfo {
  protocolVersion: number;
  networkPassphrase?: string;
}

/** One ledger entry returned by `getLedgers`. */
export interface LedgerInfo {
  sequence: number;
  hash?: string;
  closeTime?: number;
}

export interface GetLedgersArgs {
  startLedger: number;
  limit?: number;
}

export interface LedgersPage {
  ledgers: LedgerInfo[];
  latestLedger: number;
  cursor?: string;
}

/** Thrown when an RPC response does not match the expected shape (#383). */
export class RpcResponseShapeError extends Error {
  readonly provider: string;
  readonly method: string;
  readonly field: string;

  constructor(method: string, field: string, expected: string, provider: string) {
    super(`${method} response: ${field} must be ${expected} (provider ${provider})`);
    this.name = 'RpcResponseShapeError';
    this.method = method;
    this.field = field;
    this.provider = provider;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireNumber(
  value: unknown,
  method: string,
  field: string,
  provider: string,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RpcResponseShapeError(method, field, 'a number', provider);
  }
  return value;
}

function requireString(
  value: unknown,
  method: string,
  field: string,
  provider: string,
): string {
  if (typeof value !== 'string') {
    throw new RpcResponseShapeError(method, field, 'a string', provider);
  }
  return value;
}

function requireStringArray(
  value: unknown,
  method: string,
  field: string,
  provider: string,
): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new RpcResponseShapeError(method, field, 'an array of strings', provider);
  }
  return value as string[];
}

function requireBoolean(
  value: unknown,
  method: string,
  field: string,
  provider: string,
): boolean {
  if (typeof value !== 'boolean') {
    throw new RpcResponseShapeError(method, field, 'a boolean', provider);
  }
  return value;
}

/** Validate a `getEvents` response before any field is used (#383). */
export function validateGetEventsResponse(raw: unknown, provider: string): EventBatch {
  const method = 'getEvents';
  if (!isRecord(raw)) {
    throw new RpcResponseShapeError(method, '<root>', 'an object', provider);
  }
  if (!Array.isArray(raw.events)) {
    throw new RpcResponseShapeError(method, 'events', 'an array', provider);
  }
  const events: RawEvent[] = raw.events.map((entry, i) => {
    const prefix = `events[${i}]`;
    if (!isRecord(entry)) {
      throw new RpcResponseShapeError(method, prefix, 'an object', provider);
    }
    const id = requireString(entry.id, method, `${prefix}.id`, provider);
    const type = requireString(entry.type, method, `${prefix}.type`, provider);
    if (type !== 'contract' && type !== 'system') {
      throw new RpcResponseShapeError(method, `${prefix}.type`, '"contract" or "system"', provider);
    }
    const ledger = requireNumber(entry.ledger, method, `${prefix}.ledger`, provider);
    const ledgerClosedAt = requireString(
      entry.ledgerClosedAt,
      method,
      `${prefix}.ledgerClosedAt`,
      provider,
    );
    const contractId = requireString(entry.contractId, method, `${prefix}.contractId`, provider);
    const topic =
      entry.topic === undefined
        ? []
        : requireStringArray(entry.topic, method, `${prefix}.topic`, provider);
    const value = requireString(entry.value, method, `${prefix}.value`, provider);
    const txHash = requireString(entry.txHash, method, `${prefix}.txHash`, provider);
    const transactionIndex = requireNumber(
      entry.transactionIndex,
      method,
      `${prefix}.transactionIndex`,
      provider,
    );
    const operationIndex = requireNumber(
      entry.operationIndex,
      method,
      `${prefix}.operationIndex`,
      provider,
    );
    const inSuccessfulContractCall =
      entry.inSuccessfulContractCall === undefined
        ? true
        : requireBoolean(
            entry.inSuccessfulContractCall,
            method,
            `${prefix}.inSuccessfulContractCall`,
            provider,
          );
    return {
      id,
      type,
      ledger,
      ledgerClosedAt,
      contractId,
      topic,
      value,
      txHash,
      transactionIndex,
      operationIndex,
      inSuccessfulContractCall,
    };
  });
  const cursor = requireString(raw.cursor, method, 'cursor', provider);
  const latestLedger = requireNumber(raw.latestLedger, method, 'latestLedger', provider);
  const oldestLedger = requireNumber(raw.oldestLedger, method, 'oldestLedger', provider);
  return { events, cursor, latestLedger, oldestLedger };
}

/** Validate a `getLatestLedger` response (#383). */
export function validateGetLatestLedgerResponse(
  raw: unknown,
  provider: string,
): { sequence: number; closeTime?: number } {
  const method = 'getLatestLedger';
  if (!isRecord(raw)) {
    throw new RpcResponseShapeError(method, '<root>', 'an object', provider);
  }
  const sequence = requireNumber(raw.sequence, method, 'sequence', provider);
  const closeTime =
    raw.closeTime === undefined
      ? undefined
      : requireNumber(raw.closeTime, method, 'closeTime', provider);
  return { sequence, ...(closeTime !== undefined ? { closeTime } : {}) };
}

/** Validate a `getLedgers` response (#383). */
export function validateGetLedgersResponse(raw: unknown, provider: string): LedgersPage {
  const method = 'getLedgers';
  if (!isRecord(raw)) {
    throw new RpcResponseShapeError(method, '<root>', 'an object', provider);
  }
  if (!Array.isArray(raw.ledgers)) {
    throw new RpcResponseShapeError(method, 'ledgers', 'an array', provider);
  }
  const ledgers: LedgerInfo[] = raw.ledgers.map((entry, i) => {
    const prefix = `ledgers[${i}]`;
    if (!isRecord(entry)) {
      throw new RpcResponseShapeError(method, prefix, 'an object', provider);
    }
    const sequence = requireNumber(entry.sequence, method, `${prefix}.sequence`, provider);
    const hash =
      entry.hash === undefined
        ? undefined
        : requireString(entry.hash, method, `${prefix}.hash`, provider);
    const closeTime =
      entry.closeTime === undefined
        ? undefined
        : requireNumber(entry.closeTime, method, `${prefix}.closeTime`, provider);
    return {
      sequence,
      ...(hash !== undefined ? { hash } : {}),
      ...(closeTime !== undefined ? { closeTime } : {}),
    };
  });
  const latestLedger = requireNumber(raw.latestLedger, method, 'latestLedger', provider);
  const cursor =
    raw.cursor === undefined
      ? undefined
      : requireString(raw.cursor, method, 'cursor', provider);
  return { ledgers, latestLedger, ...(cursor !== undefined ? { cursor } : {}) };
}

/**
 * Thin, retrying wrapper over the Soroban RPC `getEvents` / `getHealth` /
 * `getNetwork` / `getLatestLedger` methods.
 *
 * It deliberately calls the SDK's `_getEvents`, which returns topics and values
 * as base64 XDR strings rather than parsed `ScVala` objects. Keeping the wire
 * format intact is what lets Module 2 own all decoding and lets us persist the
 * exact bytes the network produced.
 */
export class LensRpcClient {
  readonly rpcUrl: string;
  readonly #retry: RetryOptions;
  readonly #warn: (message: string) => void;
  readonly #metrics: IngestMetrics | undefined;
  readonly #limiter: RateLimiter | undefined;
  /** Host only: the `endpoint` label on /metrics must not carry API keys (#350). */
  readonly #endpoint: string;
  readonly #requestTimeoutMs: number;
  readonly #dispatcher: Dispatcher | undefined;
  #server: rpc.Server;
  #headers: Record<string, string> | undefined;

  constructor(options: RpcClientOptions) {
    this.rpcUrl = options.rpcUrl;
    this.#endpoint = endpointLabel(options.rpcUrl);
    this.#limiter = options.rateLimiter
      ?? (options.maxRequestsPerSecond !== undefined
        ? new TokenBucket({ ratePerSecond: options.maxRequestsPerSecond })
        : undefined);
    this.#headers = options.headers;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#dispatcher = buildDispatcher(options.rpcUrl, options.caFile);
    this.#server = new rpc.Server(options.rpcUrl, {
      allowHttp: options.allowHttp ?? options.rpcUrl.startsWith('http://'),
      timeout: (options.timeoutSeconds ?? 30) * 1000,
      ...(options.headers ? { headers: options.headers } : {}),
      ...(this.#dispatcher ? { fetch: this.#makeFetch() } : {}),
    });
    this.#retry = options.retry ?? {};
    this.#metrics = options.metrics;
    this.#warn = options.onWarning ?? (() => {});
  }

  /**
   * Swap the credentials used for subsequent requests (#368).
   *
   * Rebuilds the underlying SDK server with the new headers. Requests already
   * in flight hold a reference to the previous server instance and complete
   * unaffected; the next request picks up the new headers.
   */
  updateHeaders(headers: Record<string, string> | undefined): void {
    this.#headers = headers;
    this.#server = new rpc.Server(this.rpcUrl, {
      allowHttp: this.rpcUrl.startsWith('http://'),
      timeout: 30 * 1000,
      ...(headers ? { headers } : {}),
      ...(this.#dispatcher ? { fetch: this.#makeFetch() } : {}),
    });
  }

  /** The headers currently applied to outgoing requests. */
  get headers(): Record<string, string> | undefined {
    return this.#headers;
  }

  /**
   * Wrap undici's fetch so every RPC request goes through our dispatcher
   * (proxy and/or custom CA) and is bounded by a per-request `AbortSignal`.
   */
  #makeFetch(): typeof fetch {
    const dispatcher = this.#dispatcher;
    const timeoutMs = this.#requestTimeoutMs;
    return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const external = init?.signal;
      const onExternalAbort = (): void => controller.abort(external?.reason);
      if (external) {
        if (external.aborted) controller.abort(external.reason);
        else external.addEventListener('abort', onExternalAbort, { once: true });
      }
      if (timeoutMs > 0) {
        timer = setTimeout(() => controller.abort(new RpcRequestTimeoutError(timeoutMs)), timeoutMs);
      }
      try {
        return (await undiciFetch(input as string, {
          ...init,
          signal: controller.signal,
          ...(dispatcher ? { dispatcher } : {}),
        })) as unknown as Response;
      } catch (error) {
        if (controller.signal.aborted && controller.signal.reason instanceof RpcRequestTimeoutError) {
          throw controller.signal.reason;
        }
        throw error;
      } finally {
        if (timer) clearTimeout(timer);
        external?.removeEventListener('abort', onExternalAbort);
      }
    }) as typeof fetch;
  }

  async #attempt<T>(
    method: 'getHealth' | 'getLatestLedger' | 'getEvents' | 'getNetwork' | 'getLedgers',
    call: () => Promise<T>,
  ): Promise<T> {
    // Waiting for the rate limit is not part of the request's duration.
    if (this.#limiter) this.#metrics?.rpcRateLimitWait((await this.#limiter.take()) / 1000);
    const start = performance.now();
    try {
      return await call();
    } catch (error) {
      this.#metrics?.rpcError(method, error);
      throw error;
    } finally {
      this.#metrics?.rpcDuration(method, (performance.now() - start) / 1000, this.#endpoint);
    }
  }

  /** Liveness plus the node's current retention window. */
  async health(): Promise<rpc.Api.GetHealthResponse> {
    return withRetry(() => this.#attempt('getHealth', () => this.#server.getHealth()), this.#retry);
  }

  /**
   * The network the node is on, including its passphrase (#139).
   *
   * `getNetwork` is the only RPC call that reveals which network a URL is
   * actually serving. Without it, `--network mainnet --rpc-url <testnet>` looks
   * identical to a correct configuration until the wrong network's events are
   * already in the database.
   */
  async getNetwork(): Promise<rpc.Api.GetNetworkResponse> {
    return withRetry(() => this.#attempt('getNetwork', () => this.#server.getNetwork()), this.#retry);
  }

  async latestLedger(): Promise<number> {
    const res = await withRetry(
      () => this.#attempt('getLatestLedger', () => this.#server.getLatestLedger()),
      this.#retry,
    );
    return validateGetLatestLedgerResponse(res, this.rpcUrl).sequence;
  }

  /** Fetch a page of ledgers, validated against the expected shape (#383). */
  async getLedgers(args: GetLedgersArgs): Promise<LedgersPage> {
    const limit = Math.min(args.limit ?? 200, MAX_PAGE_SIZE);
    const request = { startLedger: args.startLedger, limit };
    const raw = await withRetry(
      () =>
        this.#attempt('getLedgers', () =>
          (this.#server as unknown as {
            _getLedgers?: (req: unknown) => Promise<unknown>;
          })._getLedgers
            ? (this.#server as unknown as {
                _getLedgers: (req: unknown) => Promise<unknown>;
              })._getLedgers(request)
            : (this.#server as unknown as {
                getLedgers: (req: unknown) => Promise<unknown>;
              }).getLedgers(request),
        ),
      this.#retry,
    );
    return validateGetLedgersResponse(raw, this.rpcUrl);
  }

  /**
   * Protocol version reported by the node (#384).
   *
   * `getVersionInfo` is preferred when the node exposes it; otherwise we fall
   * back to `getNetwork`, which carries the protocol version on most nodes.
   */
  async getVersionInfo(): Promise<ProtocolVersionInfo> {
    const server = this.#server as unknown as {
      getVersionInfo?: () => Promise<unknown>;
    };
    if (typeof server.getVersionInfo === 'function') {
      const raw = await withRetry(
        () =>
          this.#attempt('getNetwork', () =>
            (server.getVersionInfo as () => Promise<unknown>)(),
          ),
        this.#retry,
      );
      if (isRecord(raw)) {
        const version = raw.protocolVersion ?? raw.protocol_version;
        if (typeof version === 'number' && Number.isFinite(version)) {
          return { protocolVersion: version };
        }
      }
    }
    const net = await this.getNetwork();
    const version = (net as unknown as { protocolVersion?: unknown }).protocolVersion;
    if (typeof version !== 'number' || !Number.isFinite(version)) {
      throw new RpcResponseShapeError(
        'getNetwork',
        'protocolVersion',
        'a number',
        this.rpcUrl,
      );
    }
    return {
      protocolVersion: version,
      ...(typeof net.passphrase === 'string' ? { networkPassphrase: net.passphrase } : {}),
    };
  }

  /**
   * Compare the local clock with the latest ledger's close time (#18).
   *
   * One attempt, no retry: this is a startup diagnostic, and waiting out a
   * flaky endpoint to report on it would delay the thing it is warning about.
   */
  async clockSkew(options: { thresholdSeconds?: number; now?: () => number } = {}): Promise<ClockSkew> {
    const latest = await withRetry(
      () => this.#attempt('getLatestLedger', () => this.#server._getLatestLedger()),
      { ...this.#retry, attempts: 1 },
    );
    return measureClockSkew(
      latest.sequence,
      latest.closeTime,
      (options.now ?? Date.now)(),
      options.thresholdSeconds,
    );
  }

  /**
   * Current retention window, used to clamp a start ledger into range and to
   * tell whether a saved cursor is still inside it (#17).
   */
  async retention(): Promise<RetentionState> {
    const h = await this.health();
    return { latestLedger: h.latestLedger, oldestLedger: h.oldestLedger };
  }

  /** Fetch one page of events. Never mixes cursor and ledger-range mode. */
  async getEvents(args: GetEventsArgs): Promise<EventBatch> {
    if (args.cursor && args.startLedger !== undefined) {
      throw new Error(
        'getEvents accepts either `cursor` or `startLedger`, never both (RPC rejects the mix).',
      );
    }
    if (!args.cursor && args.startLedger === undefined) {
      throw new Error('getEvents needs either a `cursor` or a `startLedger`.');
    }

    const limit = Math.min(args.limit ?? 200, MAX_PAGE_SIZE);
    const request = args.cursor
      ? { filters: args.filters, cursor: args.cursor, limit }
      : {
          filters: args.filters,
          startLedger: args.startLedger as number,
          ...(args.endLedger !== undefined ? { endLedger: args.endLedger } : {}),
          limit,
        };

    const raw = await withRetry(
      () => this.#attempt('getEvents', () => this.#server._getEvents(request as rpc.Api.GetEventsRequest)),
      this.#retry,
    );

    // Validated before use (#383): a malformed response fails loudly, naming the field and provider.
    const batch = validateGetEventsResponse(raw, this.rpcUrl);
    this.#checkOrder(batch.events);
    return batch;
  }

  /** Ledgers and close times must never go backwards within a page (#354). */
  #checkOrder(events: RawEvent[]): void {
    const violations = findOrderViolations(events);
    if (violations.length === 0) return;
    for (const kind of ['ledger', 'close_time'] as const) {
      const count = violations.filter((v) => v.kind === kind).length;
      if (count > 0) this.#metrics?.ledgerOrderViolation(kind, count);
    }
    this.#warn(describeOrderViolations(violations, rpcHost(this.rpcUrl)));
  }

  /**
   * Poll each filter independently with its own cursor, bounded by `concurrency`.
   *
   * Ordering guarantees:
   *   - Within a chunk, events are returned in the RPC's natural order (the
   *     cursor semantics are per-request, so a chunk's page is always consistent).
   *   - Across chunks, the combined events are sorted by (ledger, transaction
   *     index, operation index, id) so callers see a deterministic global
   *     order regardless of which chunk finished first.
   *   - Each chunk advances its own cursor independently; a chunk that returns
   *     fewer than `limit` events is considered caught up for this page.
   */
  async getEventsChunked(args: GetEventsChunkedArgs): Promise<ChunkedEventBatch> {
    const { filters, cursors, startLedger, endLedger, limit, concurrency } = args;
    if (filters.length === 0) {
      throw new Error('getEventsChunked needs at least one filter.');
    }
    if (cursors && cursors.length !== filters.length) {
      throw new Error('`cursors` must have one entry per filter.');
    }
    const poolSize = Math.max(1, Math.min(concurrency ?? filters.length, filters.length));

    const results: EventBatch[] = new Array(filters.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        const i = next++;
        if (i >= filters.length) return;
        const cursor = cursors?.[i];
        results[i] = await this.getEvents({
          filters: [filters[i]!],
          ...(cursor ? { cursor: cursor } : { startLedger: startLedger as number }),
          ...(endLedger !== undefined ? { endLedger } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
      }
    };
    await Promise.all(Array.from({ length: poolSize }, () => worker()));

    const events: RawEvent[] = [];
    const nextCursors: string[] = [];
    let latestLedger = 0;
    let oldestLedger = Number.POSITIVE_INFINITY;
    for (const batch of results) {
      for (const ev of batch.events) events.push(ev);
      nextCursors.push(batch.cursor);
      latestLedger = Math.max(latestLedger, batch.latestLedger);
      oldestLedger = Math.min(oldestLedger, batch.oldestLedger);
    }
    events.sort(compareRawEvents);
    return {
      events,
      cursors: nextCursors,
      latestLedger,
      oldestLedger: oldestLedger === Number.POSITIVE_INFINITY ? 0 : oldestLedger,
    };
  }
}

export interface GetEventsChunkedArgs {
  filters: EventFilter[];
  /** One cursor per filter. Mutually exclusive with `startLedger`. */
  cursors?: string[];
  startLedger?: number;
  endLedger?: number;
  limit?: number;
  /** Maximum number of chunks in flight at once. Defaults to all chunks. */
  concurrency?: number;
}

export interface ChunkedEventBatch {
  events: RawEvent[];
  /** One next-cursor per input filter, in the same order as `filters`. */
  cursors: string[];
  latestLedger: number;
  oldestLedger: number;
}

/** Deterministic cross-chunk ordering: ledger, then tx index, operation index, then id. */
export function compareRawEvents(a: RawEvent, b: RawEvent): number {
  if (a.ledger !== b.ledger) return a.ledger - b.ledger;
  if (a.transactionIndex !== b.transactionIndex) return a.transactionIndex - b.transactionIndex;
  if (a.operationIndex !== b.operationIndex) return a.operationIndex - b.operationIndex;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * The `endpoint` label for an RPC URL (#350): its host and port only. Paid
 * providers put API keys in the path or query string, and those must never
 * reach /metrics.
 */
export function endpointLabel(rpcUrl: string): string {
  try {
    return new URL(rpcUrl).host || 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Normalise an SDK raw event into our `RawEvent` contract. */
export function toRawEvent(e: rpc.Api.RawEventResponse): RawEvent {
  return {
    id: e.id,
    type: e.type,
    ledger: e.ledger,
    ledgerClosedAt: e.ledgerClosedAt,
    contractId: e.contractId,
    topic: e.topic ?? [],
    value: e.value,
    txHash: e.txHash,
    transactionIndex: e.transactionIndex,
    operationIndex: e.operationIndex,
    // stellar-sdk 17.4 makes this optional; RPC only returns events from
    // successful calls, so a missing value means true.
    inSuccessfulContractCall: e.inSuccessfulContractCall ?? true,
  };
}

/**
 * Build `getEvents` filters for a set of contract ids, splitting into chunks
 * of at most `MAX_CONTRACT_IDS_PER_FILTER`. The RPC rejects a filter with more
 * than five contract ids, so a larger set must be split across multiple filters
 * in the same request.
 *
 * The single-filter case (one to five contracts) returns exactly one filter,
 * which is what keeps the single-contract path unchanged.
 */
export function buildFilters(
  contractIds: string[],
  topics?: string[][],
  eventType: EventType = 'contract',
): EventFilter[] {
  const base: EventFilter = {
    type: eventType,
    ...(topics && topics.length > 0 ? { topics } : {}),
  };
  if (contractIds.length === 0) {
    return [base];
  }
  const filters: EventFilter[] = [];
  for (let i = 0; i < contractIds.length; i += MAX_CONTRACT_IDS_PER_FILTER) {
    filters.push({
      ...base,
      contractIds: contractIds.slice(i, i + MAX_CONTRACT_IDS_PER_FILTER),
    });
  }
  return filters;
}
