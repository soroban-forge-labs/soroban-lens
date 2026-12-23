import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { gzip, deflate, brotliCompress, createGzip, createDeflate, createBrotliCompress } from 'node:zlib';
import { promisify } from 'node:util';

const gzipAsync = promisify(gzip);
const deflateAsync = promisify(deflate);
const brotliAsync = promisify(brotliCompress);
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  MAX_QUERY_LIMIT,
  DEFAULT_MAX_QUERY_LIMIT,
  DEFAULT_QUERY_LIMIT,
  LATEST_SCHEMA_VERSION,
  normaliseLimit,
  ContractTypedDecoder,
  decodeContractCursor,
  SpecCache,
  type EventQuery,
  type EventStore,
  type LensEvent,
  type Logger,
  type StreamState,
  type TimeBucket,
  type AggregateOp,
  type AggregateResult,
  MemoryAdminAuditLog,
  MAX_AUDIT_PAGE,
  type AdminAuditLog,
} from '@soroban-lens/store';
import { ApiError, isQueryTimeout, wantsProblemJson, PROBLEM_CONTENT_TYPE } from './errors.js';
import { createContractResolver, type ContractResolver } from './labels.js';
import { parseEventShape, shapeEvents, type EventShape } from './shape.js';
import { MIN_TOPIC_COLUMNS, eventCsvHeader, eventCsvRow, wantsCsv } from './csv.js';
import { DEFAULT_NDJSON_MAX_ROWS, NDJSON_CONTENT_TYPE, trailerLine, wantsNdjson } from './ndjson.js';
import {
  assertAddress,
  assertContractId,
  assertLedgerSequence,
  assertTxHash,
  parseActivityQuery,
  parseAggregateBucket,
  parseAggregateField,
  parseAggregateOp,
  parseEventQuery,
  parseEventQueryObject,
  parseLimit,
  parseFields,
  parseIds,
  selectFields,
  MAX_BATCH_QUERIES,
} from './params.js';
import { executeGraphQL, prepareSubscription, type GraphQLOptions, type GraphQLRequest } from './graphql.js';
import { WebhookManager, type WebhookOptions } from './webhooks.js';
import { ApiKeyAuthenticator, type ApiKeyAuthenticatorOptions } from './auth.js';
import { CidrList, resolveClientIp, type ProxyTrust } from './net.js';
import { traceStore, type LensSpan, type LensTracer } from './tracing.js';
import type { ApiKeyRecord } from '@soroban-lens/store';
import { TokenBucketLimiter, clientKey, type RateLimitOptions } from './rate-limit.js';
import { EventStreamHub, type EventStreamOptions } from './stream.js';
import { routeLabel, UNMATCHED_ROUTE, type ApiMetrics } from './metrics.js';

export interface ServerTimeouts {
  /** Max time to receive the complete request headers. */
  headersTimeoutMs?: number;
  /** Max time to receive the entire request. */
  requestTimeoutMs?: number;
  /** Idle time before a keep-alive connection is closed. Keep it above a proxy's idle timeout. */
  keepAliveTimeoutMs?: number;
}

export interface ApiServerOptions {
  store: EventStore;
  /** Contract id to label, shown on /contracts and /contracts/{id}/stats. */
  contractLabels?: Record<string, string>;
  /** Explicit HTTP timeouts; unset values keep Node's defaults. */
  timeouts?: ServerTimeouts;
  /** Allowed CORS origin(s), comma-separated. Defaults to "*" — the API is read-only and unauthenticated. */
  corsOrigin?: string;
  /** Build/version string reported by /health. */
  version?: string;
  /**
   * Network this database was indexed from, reported by /health.
   * A store holds events from exactly one network, so a UI can use this to
   * confirm it is pointed where the user thinks it is.
   */
  network?: string;
  /** Structured logger, shared with the store's own logging (#16). Defaults to silent. */
  log?: Logger;
  /**
   * Per-client-IP token-bucket limiter (#43). Off by default: without it there is
   * no limit, exactly as before it existed. /health, /openapi.json and /docs are
   * never limited, so a probe or a newcomer reading the spec cannot be locked out.
   */
  rateLimit?: RateLimitOptions;
  /**
   * API keys accepted in `X-API-Key` or `Authorization: Bearer` (#43). Off by
   * default: with no keys every request is allowed. /health, /openapi.json and
   * /docs stay open either way.
   */
  apiKeys?: string[];
  /**
   * Take the client address from `X-Forwarded-For` for rate limiting. Only enable
   * behind a proxy that sets it; the header is otherwise client-controlled.
   */
  trustProxy?: boolean;
  /**
   * Peers allowed to set `X-Forwarded-For` (#455): addresses, CIDRs or the
   * aliases `loopback`, `private`, `linklocal`. The header is read only when
   * the direct peer is one of them, and is then walked right to left past
   * every trusted hop. Takes precedence over `trustProxy`.
   */
  trustedProxies?: string[] | CidrList;
  /**
   * When set, admin routes (webhook management, `/admin/*`) answer only to
   * clients inside these networks (#454); anyone else gets 403 before the key
   * is even checked. Uses the client address after `trustedProxies`.
   */
  adminAllowlist?: string[] | CidrList;
  /** Hashed keys from the `api_keys` table (#453), checked alongside `apiKeys`. */
  storedApiKeys?: readonly ApiKeyRecord[];
  /** Called every `storedApiKeysRefreshMs` (default 30 s) to pick up keys created or revoked with `lens keys`. */
  loadStoredApiKeys?: () => readonly ApiKeyRecord[];
  storedApiKeysRefreshMs?: number;
  /** OpenTelemetry tracer (#456); see `startTracing`. Absent means no tracing and no overhead. */
  tracer?: LensTracer;
  /**
   * Most events one NDJSON response may carry (#180). Past it the stream stops
   * and its trailer line says `capped: true`. Defaults to 1,000,000.
   */
  ndjsonMaxRows?: number;
  /** Tuning for `GET /events/stream` (#42). */
  stream?: EventStreamOptions;
  /** Optional GraphQL endpoint at /graphql. Disabled unless `enabled: true` (#60). */
  graphql?: GraphQLOptions;
  /** Optional webhook subscriptions at /webhooks. Disabled unless `enabled: true` (#59). */
  webhooks?: WebhookOptions;
  /**
   * Record request counts and durations here (#184). Serving them is the
   * caller's job, on a port of its own: see `startApiMetricsServer`.
   */
  metrics?: ApiMetrics;
  /**
   * Largest request body the POST routes (webhooks, GraphQL) accept, in bytes
   * (#450). Larger bodies get `413`. Defaults to `DEFAULT_MAX_BODY_BYTES` (100 KiB).
   */
  maxBodyBytes?: number;
  /**
   * Where admin actions are recorded (#451). The binary passes a
   * `SqliteAdminAuditLog` over the database; without one an in-memory log is
   * used, which `GET /admin/audit-log` still serves.
   */
  auditLog?: AdminAuditLog;
  /** API-key options: the clock (for tests) and the "expiring soon" window (#452). */
  apiKeyOptions?: ApiKeyAuthenticatorOptions;
  /**
   * Log at `warn` any request that takes longer than this many milliseconds,
   * with its route, query and request id (#457). Defaults to 1000; 0 turns it
   * off. The live `/events/stream` is never reported, since it is meant to stay open.
   */
  slowRequestMs?: number;
  /**
   * Longest a route handler may spend before the request is answered with
   * `504` and a problem+json body suggesting a narrower filter (#459). Off by
   * default. A store that cancels its own long queries (Postgres
   * `statement_timeout`) gets the same `504` whether or not this is set.
   */
  queryTimeoutMs?: number;
  /**
   * When the unversioned routes will go away (#460). Unversioned routes send
   * `Deprecation: true` and a `Link` to their `/v1` equivalent regardless;
   * with a date set they also send `Sunset`, in HTTP-date form.
   */
  sunsetDate?: Date | string;
}

/** Default for `maxBodyBytes`: the largest request body the POST routes accept (#450). */
export const DEFAULT_MAX_BODY_BYTES = 100 * 1024;

function payloadTooLarge(maxBytes: number): ApiError {
  return new ApiError(
    413,
    'payload_too_large',
    `The request body must be at most ${maxBytes} bytes (LENS_MAX_BODY_BYTES).`,
  );
}

/**
 * Read and parse a JSON request body, refusing anything over `maxBytes`.
 *
 * A `Content-Length` over the limit is refused before a byte is read; a body
 * without one (chunked) is counted as it arrives and refused the moment it
 * passes the limit, so an oversized upload is never buffered whole.
 */
async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) throw payloadTooLarge(maxBytes);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > maxBytes) throw payloadTooLarge(maxBytes);
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') throw ApiError.badRequest('A JSON request body is required.');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw ApiError.badRequest('The request body is not valid JSON.');
  }
}

/**
 * A response written incrementally rather than built in memory (#41).
 *
 * `open` is called only when a body is actually going to be sent — never for
 * HEAD — and runs before the status line is written, so a store failure while
 * preparing the export is still an ordinary JSON 500 rather than a truncated 200.
 */
interface StreamedCsv {
  /** Sent as an attachment name; omitted for formats that are not downloads. */
  filename?: string;
  /** Defaults to CSV. */
  contentType?: string;
  open: () => Promise<AsyncIterable<string>>;
}

type HandlerResult =
  | {
      status?: number;
      body: unknown;
      contentType?: string;
      /** The handler already wrote the response (a stream), so there is nothing to send. */
      handled?: true;
    }
  | { stream: StreamedCsv };

type Handler = (ctx: {
  params: string[];
  query: URLSearchParams;
  /** Turns a contract id or a configured label into a contract id (#461). */
  resolve: ContractResolver;
  /** The request's `Accept` header, for content negotiation. */
  accept: string | string[] | undefined;
  store: EventStore;
  options: ApiServerOptions;
  /** Parsed contract specs, for the typed view of each event (#33). */
  specs: SpecCache;
  /** Present only when webhooks are enabled. */
  webhooks: WebhookManager | undefined;
  headers: IncomingMessage['headers'];
  /** Parse the request body as JSON, bounded to `maxBodyBytes`. */
  readJson: () => Promise<unknown>;
  /** The API keys, for the admin routes' scope check and the audit log's key name. */
  auth: ApiKeyAuthenticator;
  audit: AdminAuditLog;
  requestId: string;
  /** The raw exchange, for the one route that streams instead of returning a body. */
  req: IncomingMessage;
  res: ServerResponse;
  streams: EventStreamHub;
  /** Who is asking, for the per-client stream cap: the API key when one is presented, else the client IP. */
  streamKey: string;
}) => Promise<HandlerResult>;

/** Matches "/contracts/{id}/events" and friends. */
interface Route {
  method: string;
  pattern: RegExp;
  handler: Handler;
  /** Serves without reading event rows, so a pending migration does not block it. */
  exemptFromSchemaCheck?: boolean;
  /** Open to everyone: skips the rate limiter and API-key check (#43). */
  public?: boolean;
  /** Manages the instance rather than reading events: needs an admin-scoped key and passes the admin allowlist (#454). */
  admin?: boolean;
  /**
   * Carries an `ETag` and answers `If-None-Match` with 304 (#47). Such a route
   * is sent `Cache-Control: no-cache` — store it, but revalidate every time —
   * instead of `no-store`, which would stop a browser sending the validator.
   */
  etag?: boolean;
}

/**
 * How long a client should wait before retrying during a migration.
 *
 * A migration on a SQLite file is seconds, not minutes. Short enough that a
 * poller recovers promptly; long enough that it does not hammer the API while
 * the migration holds the write lock.
 */
const MIGRATION_RETRY_AFTER_SECONDS = 5;

/**
 * Data routes refuse to serve from a half-migrated database.
 *
 * /health and /openapi.json are deliberately exempt: health is how an operator
 * finds out *why* everything else is 503ing, and a spec is static. Returning
 * rows from a schema the code does not expect is worse than being briefly
 * unavailable — the rows would look plausible and be wrong.
 */
async function assertSchemaCurrent(store: EventStore): Promise<void> {
  let schemaVersion: number;
  try {
    ({ schemaVersion } = await store.getStats());
  } catch (error) {
    // A read-only connection cannot migrate, so a fresh file has no tables yet.
    if (/no such table/i.test(error instanceof Error ? error.message : String(error))) {
      throw ApiError.unavailable(
        'The database has not been migrated yet; run the indexer or `lens migrate` first.',
        MIGRATION_RETRY_AFTER_SECONDS,
      );
    }
    throw error;
  }
  if (schemaVersion === LATEST_SCHEMA_VERSION) return;
  throw ApiError.unavailable(
    `The database is at schema v${schemaVersion}, expected v${LATEST_SCHEMA_VERSION}. ` +
      'A migration is pending; see GET /health.',
    MIGRATION_RETRY_AFTER_SECONDS,
  );
}

/** Rows fetched per store query while exporting. Bounded by the configured query ceiling. */
const CSV_PAGE_SIZE = Math.min(500, MAX_QUERY_LIMIT);

/**
 * Every event matching `query`, a page at a time.
 *
 * Walks the keyset cursor so memory stays at one page however large the export.
 * `limit`, when given, caps the total rows (it is the page size everywhere
 * else); without it the export is everything that matches. `cursor` and `order`
 * are honoured, so an export can resume where an earlier page ended.
 */
async function* eachEventPage(store: EventStore, query: EventQuery): AsyncGenerator<LensEvent[]> {
  let remaining = query.limit ?? Number.POSITIVE_INFINITY;
  let cursor = query.cursor;
  while (remaining > 0) {
    const page = await store.queryEvents({
      ...query,
      limit: Math.min(remaining, CSV_PAGE_SIZE),
      ...(cursor ? { cursor } : {}),
    });
    if (page.events.length > 0) yield page.events;
    remaining -= page.events.length;
    if (!page.nextCursor) return;
    cursor = page.nextCursor;
  }
}

function topicColumnsOf(events: LensEvent[]): number {
  return events.reduce((max, e) => Math.max(max, e.topics.length), MIN_TOPIC_COLUMNS);
}

async function* csvRows(events: LensEvent[], topicColumns: number): AsyncGenerator<string> {
  yield eventCsvHeader(topicColumns);
  for (const event of events) yield eventCsvRow(event, topicColumns);
}

/**
 * Stream a filtered export as CSV.
 *
 * The header names one column per topic position, so its width has to be known
 * before the first row — and events can carry more topics than the four
 * indexed ones. One scan sizes the columns; the second writes the rows. That
 * trades a second read for a header that is correct for every row, which a
 * spreadsheet or pandas needs (a row wider than its header fails to parse).
 */
function csvExport(store: EventStore, query: EventQuery, filename: string): StreamedCsv {
  return {
    filename,
    open: async () => {
      let topicColumns = MIN_TOPIC_COLUMNS;
      for await (const events of eachEventPage(store, query)) {
        topicColumns = Math.max(topicColumns, topicColumnsOf(events));
      }
      return (async function* () {
        yield eventCsvHeader(topicColumns);
        for await (const events of eachEventPage(store, query)) {
          for (const event of events) yield eventCsvRow(event, topicColumns);
        }
      })();
    },
  };
}

/** Merge into any `Vary` already set (CORS sets `Origin`), since writeHead would replace it. */
function varyHeader(res: ServerResponse, value: string): string {
  const existing = res.getHeader('Vary');
  return existing ? `${String(existing)}, ${value}` : value;
}

/** Whether this request wants NDJSON: an explicit `?format=` always wins over `Accept`. */
function negotiatesNdjson(query: URLSearchParams, accept: string | string[] | undefined): boolean {
  return !query.get('format') && wantsNdjson(accept);
}

/**
 * Stream a filtered export as NDJSON (#180): keyset pages of `CSV_PAGE_SIZE`
 * rows, each written and dropped before the next is read, so memory stays flat
 * however long the range. One row past the cap is read to learn whether the
 * cap actually truncated anything, and is never written.
 */
function ndjsonExport(
  store: EventStore,
  specs: SpecCache,
  fields: ReturnType<typeof parseFields>,
  query: EventQuery,
  cap: number,
  shape: EventShape,
): StreamedCsv {
  return {
    contentType: `${NDJSON_CONTENT_TYPE}; charset=utf-8`,
    open: async () =>
      (async function* () {
        const wanted = Math.min(query.limit ?? Number.POSITIVE_INFINITY, cap + 1);
        let rows = 0;
        let capped = false;
        outer: for await (const page of eachEventPage(store, { ...query, limit: wanted })) {
          for (const event of await shapeEvents(page, specs, shape, fields)) {
            if (rows >= cap) {
              capped = true;
              break outer;
            }
            rows += 1;
            yield `${JSON.stringify(event)}\n`;
          }
        }
        yield trailerLine(rows, capped, cap);
      })(),
  };
}

/**
 * A stream's state plus how far behind the network it was when last sampled
 * (#181). Both numbers come from what the indexer saved, never from the RPC:
 * `lagLedgers` is as of the sample, and `sampleAgeSeconds` says how stale that
 * sample is — so a stopped indexer shows a growing age rather than a frozen
 * "0 behind". Both are null for rows saved before the sample existed.
 *
 * `status` is `failed` for a stream the indexer stopped after repeated
 * failures (#352), with `lastError` saying why, and `ok` otherwise.
 */
function withLag(
  state: StreamState,
  now: number,
): StreamState & { status: 'ok' | 'failed'; lagLedgers: number | null; sampleAgeSeconds: number | null } {
  const status = state.failedAt !== undefined ? 'failed' as const : 'ok' as const;
  if (state.latestLedger === undefined || state.latestLedgerSeenAt === undefined) {
    return { ...state, status, lagLedgers: null, sampleAgeSeconds: null };
  }
  const seen = Date.parse(state.latestLedgerSeenAt);
  return {
    ...state,
    status,
    lagLedgers: Math.max(0, state.latestLedger - state.ledger),
    sampleAgeSeconds: Number.isFinite(seen) ? Math.max(0, Math.round((now - seen) / 1000)) : null,
  };
}

const routes: Route[] = [
  {
    // Liveness plus a real write probe against the store, so a read-only volume
    // shows up here rather than as a mysterious indexer failure later.
    method: 'GET',
    pattern: /^\/health$/,
    exemptFromSchemaCheck: true,
    public: true,
    handler: async ({ store, options }) => {
      const health = await store.healthCheck();
      const stats = await store.getStats();
      return {
        status: health.ok ? 200 : 503,
        body: {
          status: health.ok ? 'ok' : 'degraded',
          detail: health.detail,
          version: options.version ?? '0.1.0',
          network: options.network ?? 'unknown',
          uptimeSeconds: Math.round(process.uptime()),
          events: stats.eventCount,
          contracts: stats.contractCount,
          schemaVersion: stats.schemaVersion,
        },
      };
    },
  },
  {
    method: 'GET',
    pattern: /^\/ledgers\/([^/]+)$/,
    handler: async ({ params, query, accept, store, specs, options }) => {
      const sequence = assertLedgerSequence(decodeURIComponent(params[0] as string));
      const summary = await store.getLedgerSummary(sequence);
      if (!summary) {
        const stats = await store.getStats();
        const min = stats.minLedger;
        const max = stats.maxLedger;
        const range = min !== null && max !== null ? ` Indexed range is ${min}-${max}.` : ' No ledgers are indexed yet.';
        throw ApiError.notFound(`No indexed events for ledger ${sequence}.${range}`);
      }
      const fields = parseFields(query);
      const eventQuery = { ...parseEventQuery(query), fromLedger: sequence, toLedger: sequence };
      if (negotiatesNdjson(query, accept)) {
        return {
          stream: ndjsonExport(store, specs, fields, eventQuery, options.ndjsonMaxRows ?? DEFAULT_NDJSON_MAX_ROWS, parseEventShape(query)),
        };
      }
      if (wantsCsv(query, accept)) {
        return { stream: csvExport(store, eventQuery, `ledger-${sequence}-events.csv`) };
      }
      const page = await store.queryEvents(eventQuery);
      return { body: { ...summary, ...page, events: selectFields(await specs.annotate(page.events), fields) } };
    },
  },
  {
    method: 'GET',
    pattern: /^\/stats$/,
    handler: async ({ store }) => {
      // topTopics answers "what event types are in here at all" without
      // paging the whole table (#30).
      // perContract (#387): rows and approximate bytes per contract, cached in the store.
      const [stats, topTopics] = await Promise.all([store.getStats({ perContract: true }), store.countByTopic(10)]);
      return { body: { ...stats, topTopics } };
    },
  },
  {
    // Indexer progress, so the UI can show lag without talking to the RPC.
    method: 'GET',
    pattern: /^\/status$/,
    handler: async ({ store }) => {
      const [stats, streams] = await Promise.all([store.getStats(), store.listStreamStates()]);
      const now = Date.now();
      return {
        body: {
          ...stats,
          // Which engine and schema this deployment runs, readable from outside (#458).
          store: { backend: store.backend, schemaVersion: stats.schemaVersion },
          streams: streams.map((s) => withLag(s, now)),
        },
      };
    },
  },
  {
    method: 'GET',
    pattern: /^\/contracts$/,
    handler: async ({ store, query, options }) => {
      const limit = parseLimit(query);
      const cursor = query.get('cursor') || undefined;
      if (cursor) {
        try {
          decodeContractCursor(cursor);
        } catch {
          throw ApiError.badRequest('"cursor" is not a valid contracts cursor.', 'cursor');
        }
      }
      const page = await store.listContractsPage(limit, cursor);
      return { body: { contracts: page.contracts.map((c) => withLabel(c, options.contractLabels)), nextCursor: page.nextCursor } };
    },
  },
  {
    // Everything one transaction emitted, in the order it happened (#168).
    method: 'GET',
    pattern: /^\/transactions\/([^/]+)$/,
    handler: async ({ params, store, specs }) => {
      const txHash = assertTxHash(decodeURIComponent(params[0] as string));
      // Event ids sort as (ledger, txIndex, opIndex, eventIndex), so ascending
      // id order is operation index then event id.
      const events: LensEvent[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await store.queryEvents({
          txHash,
          order: 'asc',
          limit: MAX_QUERY_LIMIT,
          skipTotal: true,
          ...(cursor ? { cursor } : {}),
        });
        events.push(...page.events);
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      const first = events[0];
      if (!first) throw ApiError.notFound(`No indexed events for transaction "${txHash}".`);
      return {
        body: {
          txHash: first.txHash,
          summary: {
            ledger: first.ledger,
            closedAt: first.ledgerClosedAt,
            contracts: [...new Set(events.map((e) => e.contractId))],
            eventCount: events.length,
            succeeded: events.every((e) => e.inSuccessfulContractCall),
          },
          events: await specs.annotate(events),
        },
      };
    },
  },
  {
    // First question about an address: which contracts, how often, when (#169).
    method: 'GET',
    pattern: /^\/addresses\/([^/]+)$/,
    handler: async ({ params, store }) => {
      const address = assertAddress(decodeURIComponent(params[0] as string));
      const contracts = await store.summarizeAddress(address);
      return {
        body: {
          address,
          eventCount: contracts.reduce((n, c) => n + c.eventCount, 0),
          firstLedger: contracts.length ? Math.min(...contracts.map((c) => c.firstLedger)) : null,
          lastLedger: contracts.length ? Math.max(...contracts.map((c) => c.lastLedger)) : null,
          contracts,
        },
      };
    },
  },
  {
    method: 'GET',
    pattern: /^\/contracts\/([^/]+)\/events$/,
    etag: true,
    handler: async ({ params, query, accept, store, specs, options, resolve }) => {
      const contractId = assertContractId(resolve(decodeURIComponent(params[0] as string)));
      const fields = parseFields(query);
      const shape = parseEventShape(query);
      const eventQuery = { ...parseEventQuery(query, resolve), contractId };
      if (negotiatesNdjson(query, accept)) {
        return {
          stream: ndjsonExport(store, specs, fields, eventQuery, options.ndjsonMaxRows ?? DEFAULT_NDJSON_MAX_ROWS, shape),
        };
      }
      if (wantsCsv(query, accept)) {
        return { stream: csvExport(store, eventQuery, `${contractId}-events.csv`) };
      }
      const page = await store.queryEvents(eventQuery);
      const events = await shapeEvents(page.events, specs, shape, fields);
      if (page.events.length > 0) return { body: { ...page, events } };

      // An empty page is three different situations (#58). Telling them apart
      // takes one more query, so it is only paid on the empty path: is there
      // *any* event for this contract, ignoring the filters?
      const known = await store.queryEvents({ contractId, limit: 1 });
      if (known.events.length === 0) {
        throw ApiError.notFound(
          `No indexed events for contract "${contractId}". ` +
            'The contract may not exist, or may exist on-chain but not be one this instance indexes — ' +
            'check LENS_CONTRACT_IDS.',
        );
      }
      return { body: { ...page, events, emptyReason: 'no_matching_events' } };
    },
  },
  {
    // Event counts per time bucket (#53), so "events per hour this week" is one
    // GROUP BY on closed_at_unix (#24) rather than paging every event.
    method: 'GET',
    pattern: /^\/contracts\/([^/]+)\/activity$/,
    handler: async ({ params, query, store, resolve }) => {
      const contractId = assertContractId(resolve(decodeURIComponent(params[0] as string)));
      const { bucket, from, to, topics, successfulOnly } = parseActivityQuery(query);
      const counts = await store.countByTimeBucket(
        {
          contractId,
          ...(from !== undefined ? { fromTime: from } : {}),
          ...(to !== undefined ? { toTime: to } : {}),
          ...(topics ? { topics } : {}),
          ...(successfulOnly !== undefined ? { successfulOnly } : {}),
        },
        bucket,
      );
      return {
        body: {
          contractId,
          bucket,
          buckets: counts.map((c) => ({
            start: new Date(c.start * 1000).toISOString(),
            count: c.count,
            firstLedger: c.firstLedger,
            lastLedger: c.lastLedger,
          })),
        },
      };
    },
  },
  {
    method: 'GET',
    pattern: /^\/contracts\/([^/]+)\/stats$/,
    handler: async ({ params, store, options, resolve }) => {
      const contractId = assertContractId(resolve(decodeURIComponent(params[0] as string)));
      // listContracts already computes exactly this summary per contract; the
      // route exists so a caller does not have to fetch them all and filter.
      const summary = (await store.listContracts(MAX_QUERY_LIMIT)).find(
        (c) => c.contractId === contractId,
      );
      if (!summary) {
        throw ApiError.notFound(
          `No indexed events for contract "${contractId}". ` +
            'The contract may exist on-chain but not be one this instance indexes — ' +
            'check LENS_CONTRACT_IDS.',
        );
      }
      return { body: withLabel(summary, options.contractLabels) };
    },
  },
  {
    // What typed decoding knows about a contract (#33): where its spec came
    // from and which events it declares. 404 when it was never looked up,
    // which is different from a lookup that found nothing (source "none").
    method: 'GET',
    pattern: /^\/contracts\/([^/]+)\/spec$/,
    handler: async ({ params, store, resolve, req, res }) => {
      const contractId = assertContractId(resolve(decodeURIComponent(params[0] as string)));
      const record = await store.getContractSpec(contractId);
      if (!record) {
        throw ApiError.notFound(
          `No spec has been looked up for contract "${contractId}". ` +
            'The indexer fetches specs for contracts it indexes; `lens spec fetch -c <id>` does it on demand.',
        );
      }
      let events: string[] = [];
      try {
        events = ContractTypedDecoder.fromRecord(record)?.eventNames() ?? [];
      } catch {
        // Unparseable stored entries: report the record, with no events.
      }
      const { entriesXdr: _entries, wasmHash, ...summary } = record;
      const etag = wasmHash ? `W/"${wasmHash}"` : undefined;
      const ifNoneMatch = req.headers['if-none-match'];
      if (ifNoneMatch !== undefined && etag !== undefined) {
        const opaque = (tag: string): string => tag.trim().replace(/^W\//, '');
        const match = Array.isArray(ifNoneMatch)
          ? ifNoneMatch.some((candidate) => candidate.trim() === '*' || opaque(candidate) === opaque(etag))
          : ifNoneMatch.trim() === '*' || opaque(ifNoneMatch) === opaque(etag);
        if (match) {
          res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
          res.end();
          return { body: undefined, handled: true };
        }
      }
      if (etag !== undefined) res.setHeader('ETag', etag);
      return { body: { ...summary, events } };
    },
  },
  {
    method: 'GET',
    pattern: /^\/contracts\/([^/]+)\/topics$/,
    handler: async ({ params, query, store, resolve }) => {
      const contractId = assertContractId(resolve(decodeURIComponent(params[0] as string)));
      const limit = parseLimit(query);
      return { body: { contractId, topics: await store.listTopics(contractId, { limit }) } };
    },
  },
  {
    method: 'GET',
    pattern: /^\/contracts\/([^/]+)\/top-addresses$/,
    handler: async ({ params, query, store }) => {
      const contractId = assertContractId(decodeURIComponent(params[0] as string));
      const field = query.get('field') ?? 'topic0';
      const limit = parseLimit(query);
      if (!store.listTopAddresses) {
        throw ApiError.notFound('This store does not support top-address queries.');
      }
      return { body: { contractId, addresses: await store.listTopAddresses(contractId, field, limit) } };
    },
  },
  {
    method: 'GET',
    pattern: /^\/events$/,
    etag: true,
    handler: async ({ query, accept, store, specs, options, resolve }) => {
      const csv = wantsCsv(query, accept);
      const ndjson = !csv && negotiatesNdjson(query, accept);
      const ndjsonCap = options.ndjsonMaxRows ?? DEFAULT_NDJSON_MAX_ROWS;
      // ?ids= is a batch lookup, not a filter: it resolves a known list in one
      // round trip rather than N. It short-circuits the filter path entirely,
      // since mixing "these exact events" with "events matching X" has no
      // sensible meaning.
      const fields = parseFields(query);
      const shape = parseEventShape(query);
      const ids = parseIds(query);
      if (ids) {
        const found = await Promise.all(ids.map((id) => store.getEvent(id)));
        if (ndjson) {
          const events = await shapeEvents(
            found.filter((e): e is NonNullable<typeof e> => e !== null),
            specs,
            shape,
            fields,
          );
          return {
            stream: {
              contentType: `${NDJSON_CONTENT_TYPE}; charset=utf-8`,
              open: async () =>
                (async function* () {
                  for (const event of events) yield `${JSON.stringify(event)}\n`;
                  yield trailerLine(events.length, false, ndjsonCap);
                })(),
            },
          };
        }
        if (csv) {
          const events = found.filter((e): e is NonNullable<typeof e> => e !== null);
          return { stream: { filename: 'events.csv', open: async () => csvRows(events, topicColumnsOf(events)) } };
        }
        return {
          body: {
            events: await shapeEvents(
              found.filter((e): e is NonNullable<typeof e> => e !== null),
              specs,
              shape,
              fields,
            ),
            // Reported rather than silently dropped, so a caller can tell
            // "not indexed" from "I typo'd the id".
            missing: ids.filter((_, i) => found[i] === null),
          },
        };
      }
      const eventQuery = parseEventQuery(query, resolve);
      if (csv) return { stream: csvExport(store, eventQuery, 'events.csv') };
      if (ndjson) return { stream: ndjsonExport(store, specs, fields, eventQuery, ndjsonCap, shape) };
      const page = await store.queryEvents(eventQuery);
      return { body: { ...page, events: await shapeEvents(page.events, specs, shape, fields) } };
    },
  },
  {
    // Run several filters in one request, sharing one read transaction (#432).
    // Returns an array of pages in the same order as the queries, capped on
    // query count and total rows so one request cannot ask for unbounded work.
    method: 'POST',
    pattern: /^\/batch$/,
    handler: async ({ store, specs, readJson }) => {
      const body = await readJson();
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw ApiError.badRequest('The request body must be a JSON object.');
      }
      const input = body as Record<string, unknown>;
      const rawQueries = input['queries'];
      if (!Array.isArray(rawQueries)) {
        throw ApiError.badRequest('"queries" must be an array of filter objects.', 'queries');
      }
      if (rawQueries.length === 0) {
        throw ApiError.badRequest('"queries" must contain at least one filter.', 'queries');
      }
      if (rawQueries.length > MAX_BATCH_QUERIES) {
        throw ApiError.badRequest(
          `At most ${MAX_BATCH_QUERIES} queries per batch, got ${rawQueries.length}.`,
          'queries',
        );
      }

      // Parse every filter up front so a malformed one fails fast, before any
      // store read. Each query is independent of the others.
      const queries: EventQuery[] = [];
      let totalLimit = 0;
      for (const [i, raw] of rawQueries.entries()) {
        const query = parseEventQueryObject(raw);
        const limit = query.limit ?? DEFAULT_QUERY_LIMIT;
        totalLimit += limit;
        if (totalLimit > MAX_QUERY_LIMIT) {
          throw ApiError.badRequest(
            `Total batch limit across queries must not exceed ${MAX_QUERY_LIMIT}.`,
            `queries[${i}].limit`,
          );
        }
        queries.push(query);
      }

      // One sequential pass over the store: each read sees a consistent
      // snapshot, and the brief span of the batch keeps them effectively
      // within one read transaction.
      const results: unknown[] = [];
      for (const query of queries) {
        const page = await store.queryEvents(query);
        results.push({
          ...page,
          events: await specs.annotate(page.events),
        });
      }
      return { body: { results } };
    },
  },
  {
    // Live updates (#42). Takes the same filters as /events, plus `contractId`
    // since there is no path segment to carry it. Declared before /events/{id},
    // which would otherwise read "stream" as an event id.
    method: 'GET',
    pattern: /^\/events\/stream$/,
    handler: async ({ query, req, res, streams, resolve, streamKey }) => {
      const filter = parseEventQuery(query, resolve);
      const contractId = query.get('contractId');
      const resumeFrom = lastEventId(req, query);
      await streams.subscribe(
        req,
        res,
        { ...filter, ...(contractId ? { contractId: assertContractId(resolve(contractId)) } : {}) },
        resumeFrom,
        undefined,
        streamKey,
      );
      return { body: null, handled: true };
    },
  },
  {
    // Aggregate a numeric typed field over a filter (#428). Declared before
    // /events/{id} so "aggregate" is not misread as an event id.
    method: 'GET',
    pattern: /^\/events\/aggregate$/,
    handler: async ({ query, store }) => {
      const field = parseAggregateField(query);
      const op = parseAggregateOp(query);
      const bucket = parseAggregateBucket(query);
      // `typedField` here names the field being aggregated, not a filter, so
      // strip every typed* parameter before parsing the event filter. Otherwise
      // `parseEventQuery` rejects `?typedField=amount&op=sum` because no
      // typed value constraint accompanies it.
      const filterQuery = new URLSearchParams(query);
      for (const name of ['typedField', 'typedValue', 'typedGt', 'typedGte', 'typedLt', 'typedLte']) {
        filterQuery.delete(name);
      }
      const eventQuery = parseEventQuery(filterQuery);
      const result = await store.aggregateTypedField(eventQuery, field, op, bucket);
      const body: { op: AggregateOp; typedField: string; value?: string; bucket?: TimeBucket; buckets?: { start: string; value: string }[] } = {
        op: result.op,
        typedField: result.typedField,
      };
      if (result.buckets !== undefined) {
        body.bucket = result.bucket;
        body.buckets = result.buckets.map((b) => ({
          start: new Date(b.start * 1000).toISOString(),
          value: b.value,
        }));
      } else {
        body.value = result.value ?? '0';
      }
      return { body };
    },
  },
  {
    method: 'GET',
    pattern: /^\/events\/([^/]+)$/,
    handler: async ({ params, query, store, specs }) => {
      const id = decodeURIComponent(params[0] as string);
      const fields = parseFields(query);
      const shape = parseEventShape(query);
      const event = await store.getEvent(id);
      if (!event) throw ApiError.notFound(`No indexed event with id "${id}".`);
      const [shaped] = await shapeEvents([event], specs, shape, fields);
      const include = query.get('include');
      if (include !== undefined && include !== null && include !== 'siblings') {
        throw ApiError.badRequest('"include" must be "siblings".', 'include');
      }
      if (include === 'siblings') {
        // The other events from the same transaction, in id (ledger) order.
        const page = await store.queryEvents({
          txHash: event.txHash,
          order: 'asc',
          limit: MAX_QUERY_LIMIT,
          skipTotal: true,
        });
        const siblings = page.events.filter((e) => e.id !== id);
        return { body: { ...(shaped as object), siblings: await shapeEvents(siblings, specs, shape, fields) } };
      }
      return { body: shaped };
    },
  },
  {
    method: 'GET',
    pattern: /^\/queries\/([^/]+)\/events$/,
    handler: async ({ params, query, store }) => {
      const id = decodeURIComponent(params[0] as string);
      const saved = await store.getQuery(id);
      if (!saved) throw ApiError.notFound(`No saved query with id "${id}".`);
      const urlLimit = query.get('limit');
      const page = await store.queryEvents({
        ...saved.query,
        limit: urlLimit !== undefined ? normaliseLimit(Number(urlLimit)) : saved.query.limit,
        order: (query.get('order') as 'asc' | 'desc' | undefined) ?? 'asc',
        skipTotal: false,
      });
      return {
        body: {
          queryId: id,
          query: saved.query,
          createdAt: saved.createdAt,
          total: page.total,
          events: page.events,
        },
      };
    },
  },
  {
    // Optional GraphQL over the same store (#60). GET carries the query in the
    // URL, POST in a JSON body, per the GraphQL-over-HTTP convention.
    method: 'GET',
    pattern: /^\/graphql$/,
    handler: async (ctx) => {
      const { query, store, options } = ctx;
      requireGraphQL(options);
      const variables = query.get('variables');
      let parsed: unknown;
      if (variables) {
        try {
          parsed = JSON.parse(variables);
        } catch {
          throw ApiError.badRequest('"variables" must be a JSON object.', 'variables');
        }
      }
      const request: GraphQLRequest = {
        query: query.get('query') ?? '',
        variables: parsed,
        operationName: query.get('operationName') ?? undefined,
      };
      if (wantsEventStream(ctx.accept)) return graphqlOverSse(request, ctx);
      const result = await executeGraphQL(request, store, options.graphql);
      return { status: result.status, body: result.body };
    },
  },
  {
    method: 'POST',
    pattern: /^\/graphql$/,
    handler: async (ctx) => {
      const { store, options, readJson } = ctx;
      requireGraphQL(options);
      const body = await readJson();
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw ApiError.badRequest('The request body must be a JSON object with a "query" string.');
      }
      const { query, variables, operationName } = body as Record<string, unknown>;
      const request: GraphQLRequest = {
        query: typeof query === 'string' ? query : '',
        variables,
        operationName: typeof operationName === 'string' ? operationName : undefined,
      };
      if (wantsEventStream(ctx.accept)) return graphqlOverSse(request, ctx);
      const result = await executeGraphQL(request, store, options.graphql);
      return { status: result.status, body: result.body };
    },
  },
  {
    method: 'POST',
    pattern: /^\/webhooks$/,
    admin: true,
    handler: async (ctx) => {
      const manager = requireWebhooks(ctx.webhooks, ctx.headers);
      const created = await manager.register(await ctx.readJson());
      await recordAdminAction(ctx, 'webhook.create', created.id);
      return { status: 201, body: created };
    },
  },
  {
    method: 'GET',
    pattern: /^\/webhooks$/,
    admin: true,
    handler: async ({ webhooks, headers }) => {
      return { body: { webhooks: requireWebhooks(webhooks, headers).list() } };
    },
  },
  {
    method: 'GET',
    pattern: /^\/webhooks\/([^/]+)$/,
    admin: true,
    handler: async ({ params, webhooks, headers }) => {
      return { body: requireWebhooks(webhooks, headers).get(decodeURIComponent(params[0] as string)) };
    },
  },
  {
    method: 'DELETE',
    pattern: /^\/webhooks\/([^/]+)$/,
    handler: async (ctx) => {
      const id = decodeURIComponent(ctx.params[0] as string);
      requireWebhooks(ctx.webhooks, ctx.headers).remove(id);
      await recordAdminAction(ctx, 'webhook.delete', id);
      return { body: { deleted: true, id } };
    },
  },
  {
    // #452: every configured key's name, scope and expiry, soonest expiry
    // first. `?expiringWithinDays=N` keeps only keys that expire within N days
    // and have not yet.
    method: 'GET',
    pattern: /^\/admin\/keys$/,
    handler: async ({ req, auth, query }) => {
      requireAdmin(auth, req);
      const raw = query.get('expiringWithinDays');
      if (raw !== null) {
        const days = Number(raw);
        if (raw.trim() === '' || !Number.isFinite(days) || days < 0 || days > 3650) {
          throw ApiError.badRequest('"expiringWithinDays" must be a number of days between 0 and 3650.', 'expiringWithinDays');
        }
        return { body: { keys: auth.expiringSoon(days * 24 * 60 * 60 * 1000) } };
      }
      return { body: { keys: auth.list() } };
    },
  },
  {
    // #451: admin actions, newest first, paged with `before`.
    method: 'GET',
    pattern: /^\/admin\/audit-log$/,
    handler: async ({ req, auth, audit, query }) => {
      requireAdmin(auth, req);
      const limit = query.get('limit');
      const before = query.get('before');
      const action = query.get('action');
      const parsedLimit = limit === null ? undefined : Number(limit);
      if (parsedLimit !== undefined && (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_AUDIT_PAGE)) {
        throw ApiError.badRequest(`"limit" must be an integer between 1 and ${MAX_AUDIT_PAGE}.`, 'limit');
      }
      const parsedBefore = before === null ? undefined : Number(before);
      if (parsedBefore !== undefined && (!Number.isInteger(parsedBefore) || parsedBefore < 1)) {
        throw ApiError.badRequest('"before" must be a positive integer (a previous page\'s nextCursor).', 'before');
      }
      return {
        body: await audit.list({
          ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}),
          ...(parsedBefore !== undefined ? { before: parsedBefore } : {}),
          ...(action ? { action } : {}),
        }),
      };
    },
  },
  {
    method: 'POST',
    pattern: /^\/queries$/,
    handler: async ({ store, readJson }) => {
      const body = await readJson();
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        throw ApiError.badRequest('The request body must be a JSON object.');
      }
      const { query } = body as { query?: unknown };
      if (typeof query !== 'object' || query === null || Array.isArray(query)) {
        throw ApiError.badRequest('"query" must be an object (an EventQuery filter).', 'query');
      }
      const id = await store.saveQuery(query as EventQuery);
      return { status: 201, body: { id } };
    },
  },
  {
    // Events that exhausted their retries. The record is how a receiver that
    // was down for longer than the retry window finds out what it missed.
    method: 'GET',
    pattern: /^\/webhooks\/([^/]+)\/dead-letters$/,
    admin: true,
    handler: async ({ params, webhooks, headers }) => {
      const id = decodeURIComponent(params[0] as string);
      return { body: { deadLetters: requireWebhooks(webhooks, headers).deadLetters(id) } };
    },
  },
  {
    method: 'GET',
    pattern: /^\/openapi\.json$/,
    exemptFromSchemaCheck: true,
    public: true,
    handler: async () => ({
      body: await servedSpec(),
      contentType: 'application/json; charset=utf-8',
    }),
  },
  {
    // A browsable page over the same spec /openapi.json serves, for a
    // newcomer who would rather click through routes than read raw JSON.
    // Redoc reads /openapi.json client-side, same-origin, so this route
    // itself never needs to know the spec's content and stays exempt from
    // the schema-currency check the same way the JSON route already is.
    method: 'GET',
    pattern: /^\/docs$/,
    exemptFromSchemaCheck: true,
    public: true,
    handler: async () => ({
      body: DOCS_HTML,
      contentType: 'text/html; charset=utf-8',
    }),
  },
];

function withLabel<T extends { contractId: string }>(summary: T, labels: Record<string, string> | undefined): T & { label?: string } {
  const label = labels && Object.hasOwn(labels, summary.contractId) ? labels[summary.contractId] : undefined;
  return label !== undefined ? { ...summary, label } : summary;
}

/** True when the client asked for Server-Sent Events (`Accept: text/event-stream`). */
function wantsEventStream(accept: string | string[] | undefined): boolean {
  const value = Array.isArray(accept) ? accept.join(',') : (accept ?? '');
  return /(^|,)\s*text\/event-stream\s*(;|,|$)/i.test(value);
}

const SSE_COMPLETE = 'event: complete\ndata: \n\n';

/**
 * GraphQL over Server-Sent Events (#443), following the "distinct connections"
 * mode of the GraphQL-over-SSE protocol that `graphql-sse` clients speak: one
 * request per operation, each result an `event: next` message, and an
 * `event: complete` when the operation ends.
 *
 * A subscription is attached to the same `EventStreamHub` that serves
 * `GET /events/stream`, so it shares that route's single poller, its
 * backpressure handling, its `maxStreams` cap and its `Last-Event-ID` resume.
 * A query sent this way answers with one `next` and a `complete`. A document
 * that fails validation or the depth/cost limits is answered as plain JSON
 * with status 400 before any stream opens.
 */
async function graphqlOverSse(
  request: GraphQLRequest,
  ctx: Parameters<Handler>[0],
): Promise<HandlerResult> {
  const { req, res, store, options, streams, query } = ctx;
  const prepared = prepareSubscription(request, store, options.graphql);
  if (prepared.kind === 'error') return { status: prepared.result.status, body: prepared.result.body };

  if (prepared.kind === 'query') {
    const result = await executeGraphQL(request, store, options.graphql);
    if (result.status !== 200) return { status: result.status, body: result.body };
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
    });
    if (req.method !== 'HEAD') res.write(`event: next\ndata: ${JSON.stringify(result.body)}\n\n${SSE_COMPLETE}`);
    res.end();
    return { body: null, handled: true };
  }

  const { subscription } = prepared;
  await streams.subscribe(req, res, subscription.query, lastEventId(req, query), {
    // `id:` lets an EventSource that reconnects resume with Last-Event-ID.
    frame: async (event) =>
      `event: next\nid: ${event.id}\ndata: ${JSON.stringify(await subscription.render(event))}\n\n`,
    closing: SSE_COMPLETE,
  });
  return { body: null, handled: true };
}

/**
 * Admin routes need an `admin`-scoped key. With no keys configured there is no
 * way to tell an admin from anyone else, so the routes do not exist (404).
 */
function requireAdmin(auth: ApiKeyAuthenticator, req: IncomingMessage): void {
  if (!auth.enabled) {
    throw ApiError.notFound('Admin routes need LENS_API_KEYS with at least one admin-scoped key.');
  }
  if (!auth.hasScope(req, 'admin')) throw ApiError.forbidden('This route needs an API key with the "admin" scope.');
}

/**
 * Record an admin action (#451). The actor is the API key's name, never the
 * key; webhook routes authorised by `LENS_WEBHOOKS_TOKEN` alone are recorded as
 * `webhooks-token`. A failure to record is logged and does not undo the action,
 * which has already happened.
 */
async function recordAdminAction(ctx: Parameters<Handler>[0], action: string, target: string): Promise<void> {
  const keyName = ctx.auth.keyName(ctx.req) ?? (ctx.options.webhooks?.authToken ? 'webhooks-token' : 'anonymous');
  try {
    await ctx.audit.record({ keyName, action, target, requestId: ctx.requestId });
  } catch (error) {
    ctx.options.log?.warn(
      'audit_record_failed',
      `could not record ${action} on ${target}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** 404 rather than 403 while disabled: the endpoint simply does not exist. */
function requireGraphQL(options: ApiServerOptions): void {
  if (!options.graphql?.enabled) {
    throw ApiError.notFound('GraphQL is disabled. Start the API with LENS_GRAPHQL=1 to enable /graphql.');
  }
}

function requireWebhooks(
  webhooks: WebhookManager | undefined,
  headers: IncomingMessage['headers'],
): WebhookManager {
  if (!webhooks) {
    throw ApiError.notFound('Webhook subscriptions are disabled. Start the API with LENS_WEBHOOKS=1 to enable /webhooks.');
  }
  const auth = headers['authorization'];
  webhooks.authorize(Array.isArray(auth) ? auth[0] : auth);
  return webhooks;
}

/**
 * Exactly what the /docs page loads: Redoc from jsDelivr, its injected styles
 * and Google-hosted fonts, a blob: web worker, data: images, and the spec from
 * the same origin.
 */
const DOCS_CSP = [
  "default-src 'none'",
  "script-src https://cdn.jsdelivr.net 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  'font-src https://fonts.gstatic.com',
  'img-src data: https:',
  "connect-src 'self'",
  'worker-src blob:',
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * Redoc, pinned to an exact version from a CDN — not `@latest`, so an
 * unrelated Redoc release can never change what this route serves. Reads
 * /openapi.json itself, so this page carries no spec content of its own and
 * cannot drift from the committed spec the way a static copy could.
 */
const DOCS_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>soroban-lens API</title>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>body { margin: 0; padding: 0; }</style>
</head>
<body>
  <redoc spec-url="/openapi.json"></redoc>
  <script src="https://cdn.jsdelivr.net/npm/redoc@2.5.4/bundles/redoc.standalone.js"></script>
</body>
</html>
`;

/**
 * The committed spec with the live query ceiling patched in.
 *
 * MAX_QUERY_LIMIT is configurable (#55), so a spec that always claimed 1000
 * would be wrong on any instance that changed it — and the spec is what a
 * generated client trusts. The file on disk stays the documented default; only
 * what is served reflects the running configuration.
 */
async function servedSpec(): Promise<string> {
  const raw = await readFile(join(packageRoot(), 'openapi.json'), 'utf8');
  if (MAX_QUERY_LIMIT === DEFAULT_MAX_QUERY_LIMIT) return raw;

  const spec = JSON.parse(raw) as {
    components?: { parameters?: Record<string, { schema?: { maximum?: number } }> };
  };
  const limit = spec.components?.parameters?.['Limit'];
  if (limit?.schema) limit.schema.maximum = MAX_QUERY_LIMIT;
  return JSON.stringify(spec, null, 2);
}

function packageRoot(): string {
  // dist/server.js -> package root
  return join(dirname(fileURLToPath(import.meta.url)), '..');
}

/** Responses currently being served, per server, so shutdown can wait for them. */
const inFlight = new WeakMap<Server, Set<ServerResponse>>();
const draining = new WeakSet<Server>();

export interface ShutdownOptions {
  /** How long to wait for in-flight requests before dropping them. Default 10000. */
  timeoutMs?: number;
}

/**
 * Stop accepting connections and wait for in-flight requests to finish.
 *
 * Requests still running after `timeoutMs` have their connections destroyed so
 * shutdown cannot hang forever. Resolves only once the server is closed, so
 * the caller can then close the store without pulling it out from under a
 * request being served.
 *
 * @returns whether the timeout was hit and connections were force-closed.
 */
export async function shutdownApiServer(
  server: Server,
  options: ShutdownOptions = {},
): Promise<{ forced: boolean }> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  draining.add(server);

  const closed = new Promise<void>((resolve) => {
    // The callback also fires with an error when the server was never
    // listening; either way there is nothing left to wait for.
    server.close(() => resolve());
  });
  // Idle keep-alive connections would otherwise hold close() open until they
  // time out. Busy ones are left alone and close after their response.
  server.closeIdleConnections();

  let forced = false;
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      forced = (inFlight.get(server)?.size ?? 0) > 0;
      server.closeAllConnections();
      resolve();
    }, timeoutMs);
  });

  await Promise.race([closed, timedOut]);
  clearTimeout(timer);
  await closed;
  return { forced };
}

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

/** The id a reconnecting EventSource sends, or `?lastEventId=` for a client that cannot set headers. */
function lastEventId(req: IncomingMessage, query: URLSearchParams): string | undefined {
  const header = req.headers['last-event-id'];
  const value = ((Array.isArray(header) ? header[0] : header) ?? query.get('lastEventId') ?? '').trim();
  return value !== '' && value.length <= 200 ? value : undefined;
}

/**
 * The validator for a list response (#47): newest event id + route + filter.
 *
 * Weak, because the representation is semantically the same across
 * `Accept-Encoding` variants. Repeated parameters keep their relative order —
 * `topic` is positional — and only the keys are sorted, so `?a=1&b=2` and
 * `?b=2&a=1` share a tag but `?topic=x&topic=y` and `?topic=y&topic=x` do not.
 */
async function entityTag(
  store: EventStore,
  path: string,
  params: URLSearchParams,
  representation: string,
): Promise<string> {
  const newest = (await store.getLatestEventId()) ?? '';
  const filter = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const hash = createHash('sha1')
    .update(`${newest}\n${path}\n${filter}\n${representation}`)
    .digest('base64url');
  return `W/"${hash}"`;
}

/** Weak comparison, per RFC 9110 §13.1.2: `If-None-Match` ignores the `W/` prefix. */
function matchesEntityTag(header: string | string[] | undefined, etag: string): boolean {
  const value = Array.isArray(header) ? header.join(',') : header;
  if (!value) return false;
  const opaque = (tag: string): string => tag.trim().replace(/^W\//, '');
  return value.split(',').some((candidate) => candidate.trim() === '*' || opaque(candidate) === opaque(etag));
}

/**
 * Build the HTTP server.
 *
 * Plain `node:http` with a regex table rather than a framework: the whole
 * surface is eight read-only GET routes, and a dependency-light stack is a
 * stated goal of the project. If this ever grows auth, rate limiting or
 * content negotiation, that is the moment to reach for a framework.
 */
export function createApiServer(options: ApiServerOptions): Server {
  // Traced only when a tracer is given (#456): otherwise the store is used
  // as is and tracing costs nothing.
  const store = options.tracer ? traceStore(options.store, options.tracer) : options.store;
  const tracer = options.tracer;
  const log = options.log ?? { debug() {}, info() {}, warn() {}, error() {} };
  const corsOrigin = options.corsOrigin ?? '*';
  // A comma-separated list: echo the request's Origin only when it is listed.
  const corsAllowed = corsOrigin.split(',').map((o) => o.trim()).filter(Boolean);
  const corsAny = corsAllowed.includes('*');
  const limiter = options.rateLimit ? new TokenBucketLimiter(options.rateLimit) : undefined;
  const auth = new ApiKeyAuthenticator(
    options.apiKeys ?? [],
    options.apiKeyOptions ?? {},
    options.storedApiKeys ?? options.loadStoredApiKeys?.() ?? [],
  );
  const audit = options.auditLog ?? new MemoryAdminAuditLog();
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const asCidrs = (v: string[] | CidrList | undefined): CidrList | undefined =>
    v === undefined ? undefined : v instanceof CidrList ? v : new CidrList(v);
  const trustedProxies = asCidrs(options.trustedProxies);
  const trustProxy: ProxyTrust = trustedProxies && trustedProxies.size > 0 ? trustedProxies : options.trustProxy ? 'all' : undefined;
  const adminAllowlist = asCidrs(options.adminAllowlist);
  let keyRefresh: NodeJS.Timeout | undefined;
  if (options.loadStoredApiKeys) {
    const load = options.loadStoredApiKeys;
    keyRefresh = setInterval(() => {
      try {
        auth.setStoredKeys(load());
      } catch (error) {
        log.warn('api_keys_refresh_failed', 'could not refresh API keys; keeping the previous set', { error: error instanceof Error ? error.message : String(error) });
      }
    }, options.storedApiKeysRefreshMs ?? 30_000);
    keyRefresh.unref();
  }
  const resolve = createContractResolver(options.contractLabels);
  const slowRequestMs = options.slowRequestMs ?? DEFAULT_SLOW_REQUEST_MS;
  const queryTimeoutMs = options.queryTimeoutMs;
  const sunsetHeader = options.sunsetDate !== undefined ? new Date(options.sunsetDate).toUTCString() : undefined;
  if (sunsetHeader === 'Invalid Date') throw new RangeError('sunsetDate must be a valid date.');
  // One per server: specs are per database, and the TTL is what lets a spec
  // the indexer fetches after startup show up without restarting the API.
  const specs = new SpecCache((contractId) => store.getContractSpec(contractId), {
    // #157: each event decodes with the spec live at its ledger.
    loadVersions: (contractId) => store.listContractSpecVersions(contractId),
  });
  const webhooks = options.webhooks?.enabled ? new WebhookManager(store, options.webhooks, log) : undefined;
  const streams = new EventStreamHub(store, (events) => specs.annotate(events), log, options.stream);

  const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    void handle(req, res);
  });
  const { headersTimeoutMs, requestTimeoutMs, keepAliveTimeoutMs } = options.timeouts ?? {};
  if (headersTimeoutMs !== undefined) server.headersTimeout = headersTimeoutMs;
  if (requestTimeoutMs !== undefined) server.requestTimeout = requestTimeoutMs;
  if (keepAliveTimeoutMs !== undefined) server.keepAliveTimeout = keepAliveTimeoutMs;
  if (webhooks) {
    webhooks.start();
    // The dispatcher's timer is unref'd, but stopping it explicitly also ends
    // any delivery that is sleeping between retries.
    server.on('close', () => webhooks.stop());
  }
  const active = new Set<ServerResponse>();
  inFlight.set(server, active);

  // An open event stream never ends on its own, so without this `close()` would
  // wait on it forever and a shutdown signal would hang.
  const closeServer = server.close.bind(server);
  server.close = ((callback?: (err?: Error) => void) => {
    streams.closeAll();
    if (keyRefresh) clearInterval(keyRefresh);
    return closeServer(callback);
  }) as Server['close'];

  // WebSocket live feed: shares the same poll-and-drain broadcast loop as SSE.
  const wss = new WebSocketServer({ server, path: '/events/ws' });
  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    const url = new URL(req.url ?? '', `http://${req.headers.host}`);
    const filter = parseEventQuery(url.searchParams);
    const contractId = url.searchParams.get('contractId');
    const query: EventQuery = {
      ...filter,
      ...(contractId ? { contractId: assertContractId(contractId) } : {}),
    };
    streams.subscribeWs(ws, query);
  });

  return server;

  function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!tracer) return handleRequest(req, res);
    const method = req.method ?? 'GET';
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    return tracer.span(
      `${method}`,
      { 'http.request.method': method, 'url.path': path },
      (span) =>
        // The span lasts until the response is finished (or the client goes),
        // not just until the handler returns: streams outlive their handler.
        new Promise<void>((resolve) => {
          res.once('close', () => {
            span.setAttribute('http.response.status_code', res.statusCode);
            resolve();
          });
          void handleRequest(req, res, span);
        }),
      req.headers,
    );
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse, span?: LensSpan): Promise<void> {
    active.add(res);
    res.once('close', () => active.delete(res));
    // While draining, tell keep-alive clients to reconnect elsewhere instead of
    // reusing a connection that is about to go away.
    if (draining.has(server)) res.setHeader('Connection', 'close');

    const started = Date.now();
    // Set once a route matches; until then a request counts as unmatched, so
    // an unknown path adds to one series instead of creating a new one.
    let metricsRoute = UNMATCHED_ROUTE;
    let pretty = false;
    if (options.metrics) {
      const metrics = options.metrics;
      const startedAt = performance.now();
      // 'close' fires for completed and aborted responses alike.
      res.once('close', () => {
        metrics.observe(metricsRoute, req.method, res.statusCode, (performance.now() - startedAt) / 1000);
      });
    }
    // The base is a placeholder; only pathname and search are ever read.
    const url = new URL(req.url ?? '/', 'http://localhost');

    // Honour an id a trusted upstream (a gateway, a load balancer) already
    // assigned, so the same request keeps one id end to end rather than a
    // new one appearing at each hop; generate one otherwise. v0.1 already
    // assumes a trusted network for exactly this kind of header.
    const inbound = req.headers['x-request-id'];
    const requestId =
      (Array.isArray(inbound) ? inbound[0] : inbound)?.trim().slice(0, 200) || randomUUID();
    res.setHeader('X-Request-Id', requestId);
    // One line per slow request (#457), written when the response is done so
    // the duration and status are final. 'close' fires for aborted ones too.
    if (slowRequestMs > 0 && !/^\/(?:v1\/)?events\/stream\/?$/.test(url.pathname)) {
      res.once('close', () => {
        const durationMs = Date.now() - started;
        if (durationMs <= slowRequestMs) return;
        log.warn(
          'slow_request',
          `${req.method} ${url.pathname}${url.search} took ${durationMs}ms (over ${slowRequestMs}ms)`,
          {
            method: req.method,
            route: metricsRoute,
            path: url.pathname,
            query: url.search.replace(/^\?/, ''),
            status: res.statusCode,
            durationMs,
            thresholdMs: slowRequestMs,
            requestId,
          },
        );
      });
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (url.pathname === '/docs') res.setHeader('Content-Security-Policy', DOCS_CSP);

    if (corsAny) {
      res.setHeader('Access-Control-Allow-Origin', '*');
    } else {
      res.setHeader('Vary', 'Origin');
      const origin = req.headers.origin;
      if (origin && corsAllowed.includes(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-API-Key, If-None-Match, Last-Event-ID',
    );
    // Without this a browser hides ETag and Retry-After from cross-origin scripts.
    res.setHeader('Access-Control-Expose-Headers', 'ETag, Link, Retry-After, X-Request-Id, Deprecation');
    res.setHeader('Access-Control-Expose-Headers', 'ETag, Retry-After, X-Request-Id, Deprecation, Sunset, Link');

    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    // HEAD is GET without the body. RFC 9110 requires the headers to be the
    // ones GET would have sent, so it runs the real handler and drops the
    // payload at the end rather than short-circuiting to an empty 200 —
    // Content-Length, Content-Type and the status all stay truthful, including
    // on a 404. Monitoring tools use HEAD routinely and used to get a 405.
    const isHead = req.method === 'HEAD';
    const method = isHead ? 'GET' : req.method;

    try {
      const rawPath = url.pathname.replace(/\/+$/, '') || '/';
      const versioned = rawPath.startsWith('/v1/') || rawPath === '/v1';
      const path = versioned ? rawPath.slice(3) || '/' : rawPath;
      const candidates = routes.filter((r) => r.pattern.test(path));
      // Labelled from the pattern, a fixed string, before auth and the rate
      // limit, so a 401 or 429 on a real route lands on that route's series;
      // a 405 does too, since the path is known even when the method is not.
      const labelled = candidates.find((r) => r.method === method) ?? candidates[0];
      if (labelled) metricsRoute = routeLabel(labelled.pattern);
      if (span && labelled) {
        span.updateName(`${req.method} ${metricsRoute}`);
        span.setAttribute('http.route', metricsRoute);
      }

      // The unversioned paths are on their way out (#460): say so on every
      // response from one, errors included, and point at the /v1 equivalent.
      if (!versioned && candidates.length > 0) {
        res.setHeader('Deprecation', 'true');
        if (sunsetHeader) res.setHeader('Sunset', sunsetHeader);
        res.appendHeader('Link', `</v1${rawPath === '/' ? '' : rawPath}${url.search}>; rel="successor-version"`);
      }

      // Before the 404 and the schema check, so a caller who is throttled or
      // unauthenticated learns nothing about which routes exist or what state the
      // database is in. The limiter runs first: it is what stops key guessing.
      // Public only when every route on this path is (/health, /openapi.json, /docs).
      const isPublic = candidates.length > 0 && candidates.every((r) => r.public);
      if (!isPublic) {
        if (limiter) {
          const decision = limiter.take(clientKey(req, trustProxy));
          if (!decision.allowed) {
            throw ApiError.tooManyRequests(
              `Rate limit exceeded. Retry in ${decision.retryAfterSeconds}s.`,
              decision.retryAfterSeconds,
            );
          }
        }
        // Admin routes: the network check comes first and gives nothing away
        // about keys; the scope check follows the ordinary key check.
        const adminRoute = candidates.some((r) => r.admin) || path.startsWith('/admin/');
        if (adminRoute && adminAllowlist && adminAllowlist.size > 0) {
          const ip = resolveClientIp(req, trustProxy);
          if (!adminAllowlist.has(ip)) {
            log.warn('admin_forbidden', `admin route ${path} refused: ${ip} is outside LENS_ADMIN_ALLOWLIST`, { path, ip });
            throw ApiError.forbidden('Admin routes are not reachable from this address.');
          }
        }
        const check = auth.check(req);
        if (!check.ok) {
          throw ApiError.unauthorized(
            check.reason === 'expired'
              ? `The API key "${check.entry.name}" expired at ${new Date(check.entry.expiresAt as number).toISOString()}. Ask an administrator for a new key.`
              : check.reason === 'invalid'
                ? 'The API key is not valid.'
                : 'This instance requires an API key: send X-API-Key or Authorization: Bearer <key>.',
          );
        }
        if (adminRoute && auth.enabled && !auth.hasScope(req, 'admin')) {
          throw ApiError.forbidden('This route needs an admin-scoped API key.');
        }
      }

      if (candidates.length === 0) {
        throw ApiError.notFound(`No route for ${req.method} ${path}. See GET /openapi.json.`);
      }
      const route = candidates.find((r) => r.method === method);
      // Checked before the route so it is rejected the same way everywhere.
      pretty = parsePretty(url.searchParams);
      if (!route) {
        const allowed = [...new Set(candidates.map((r) => r.method))];
        throw new ApiError(
          405,
          'method_not_allowed',
          `${path} accepts ${allowed.join(', ')} only.`,
          undefined,
          // HEAD rides along with GET (RFC 9110), so Allow must say so.
          allowed.flatMap((m) => (m === 'GET' ? ['GET', 'HEAD'] : [m])).join(', '),
        );
      }

      // Everything except /health and /openapi.json reads rows, so everything
      // else waits for the schema to be current.
      if (!route.exemptFromSchemaCheck) await assertSchemaCurrent(store);

      // A poll that finds nothing new is answered from the validator alone,
      // without running the query or serialising a page (#47).
      // The event routes serve JSON or CSV from one URL, negotiated on Accept /
      // ?format=, so the validator must differ per representation.
      const etag = route.etag
        ? await entityTag(
            store,
            path,
            url.searchParams,
            wantsCsv(url.searchParams, req.headers.accept)
              ? 'csv'
              : negotiatesNdjson(url.searchParams, req.headers.accept)
                ? 'ndjson'
                : 'json',
          )
        : undefined;
      if (etag && matchesEntityTag(req.headers['if-none-match'], etag)) {
        res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache', Vary: varyHeader(res, 'Accept, Accept-Encoding') });
        res.end();
        log.info(
          'request_handled',
          `${req.method} ${url.pathname}${url.search} -> 304 (${Date.now() - started}ms)`,
          { method: req.method, path: url.pathname, status: 304, durationMs: Date.now() - started, requestId },
        );
        return;
      }

      const match = route.pattern.exec(path);
      const handled = route.handler({
        params: match ? match.slice(1) : [],
        resolve,
        query: url.searchParams,
        accept: req.headers.accept,
        store,
        options,
        specs,
        webhooks,
        headers: req.headers,
        readJson: () => readJsonBody(req, maxBodyBytes),
        auth,
        audit,
        requestId,
        req,
        res,
        streams,
        streamKey: clientKey(req, trustProxy, auth.presentedKey(req)),
      });
      const result = await (queryTimeoutMs ? withQueryTimeout(handled, queryTimeoutMs) : handled);

      if ('stream' in result) {
        await sendStream(res, result.stream, isHead, req.headers['accept-encoding']);
        const durationMs = Date.now() - started;
        log.info(
          'request_handled',
          `${req.method} ${url.pathname}${url.search} -> 200 stream (${durationMs}ms)`,
          { method: req.method, path: url.pathname, status: 200, durationMs, requestId },
        );
        return;
      }

      if (!result.handled) {
        if ((result.status ?? 200) === 200) setPaginationLinks(res, url, result.body);
        await send(
          res,
          result.status ?? 200,
          result.body,
          result.contentType,
          isHead,
          req.headers['accept-encoding'],
          etag && (result.status ?? 200) === 200 ? { etag } : undefined,
          cacheControlFor(req.method, path),
          pretty,
        );
      }
      const status = result.status ?? 200;
      const durationMs = Date.now() - started;
      log.info(
        'request_handled',
        `${req.method} ${url.pathname}${url.search} -> ${status} (${durationMs}ms)`,
        { method: req.method, path: url.pathname, status, durationMs, requestId },
      );
    } catch (error) {
      // A failure after a streamed body has started cannot become a JSON error:
      // the status line is already sent. Cut the connection so the client sees
      // an aborted download rather than a CSV that quietly ends early.
      if (res.headersSent) {
        // The client hanging up on a long download is routine, not a server fault.
        const aborted = (error as NodeJS.ErrnoException)?.code === 'ERR_STREAM_PREMATURE_CLOSE';
        if (aborted) {
          log.info('request_aborted', `${req.method} ${url.pathname} aborted by the client`, {
            method: req.method,
            path: url.pathname,
            requestId,
          });
        } else {
          log.error(
            'request_failed',
            `${req.method} ${url.pathname} failed mid-stream: ${error instanceof Error ? error.stack : error}`,
            { method: req.method, path: url.pathname, requestId },
          );
        }
        // No argument: an error here would surface as an unhandled 'error' event on res.
        res.destroy();
        return;
      }
      const apiError =
        error instanceof ApiError
          ? error
          : isQueryTimeout(error)
            ? ApiError.queryTimeout()
            : new ApiError(500, 'internal_error', error instanceof Error ? error.message : String(error));
      if (apiError.allow) res.setHeader('Allow', apiError.allow);
      if (apiError.wwwAuthenticate) res.setHeader('WWW-Authenticate', apiError.wwwAuthenticate);
      if (apiError.retryAfterSeconds !== undefined) {
        res.setHeader('Retry-After', String(apiError.retryAfterSeconds));
      }
      // The rest of an oversized body is still on the wire. Reusing the
      // connection would read it as the next request (or stall the client),
      // so close it once this response is sent.
      if (apiError.status === 413) res.setHeader('Connection', 'close');
      if (apiError.status >= 500) {
        log.error(
          'request_failed',
          `${req.method} ${url.pathname} -> ${apiError.status}: ${error instanceof Error ? error.stack : error}`,
          { method: req.method, path: url.pathname, status: apiError.status, requestId },
        );
      }
      const problem = wantsProblemJson(req.headers.accept);
      await send(
        res,
        apiError.status,
        problem ? apiError.toProblem(requestId) : apiError.toBody(requestId),
        problem ? PROBLEM_CONTENT_TYPE : undefined,
        isHead,
        req.headers['accept-encoding'],
        undefined,
        undefined,
        // A bad ?pretty= value is itself reported; format that error readably
        // whenever the client clearly meant "yes".
        pretty || PRETTY_TRUE.has(url.searchParams.get('pretty') ?? ''),
      );
    }
  }
}

/** Default for `slowRequestMs`: a request over a second is worth a line in the log. */
const DEFAULT_SLOW_REQUEST_MS = 1000;

/**
 * Reject with a 504 if `work` is still running after `ms` (#459). The store
 * cannot always be told to stop — a `node:sqlite` read runs to completion —
 * so this frees the client and the response, not the query itself.
 */
async function withQueryTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(ApiError.queryTimeout()), ms);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
    // The losing promise may reject later; that must not become unhandled.
    work.catch(() => undefined);
  }
}

// An event fetched by id never changes (short of a redecode) and the spec only
// changes with a deploy; everything else stays no-store.
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=60';
function cacheControlFor(method: string | undefined, path: string): string | undefined {
  if (method !== 'GET' && method !== 'HEAD') return undefined;
  if (path === '/openapi.json') return IMMUTABLE_CACHE_CONTROL;
  if (/^\/events\/(?!stream$)[^/]+$/.test(path)) return IMMUTABLE_CACHE_CONTROL;
  return undefined;
}

// Below this, gzip/deflate's own framing overhead can cost more than it
// saves — matches the same "measure before compressing unconditionally"
// finding #35 made for the raw-XDR columns, applied here rather than assumed.
const COMPRESSION_THRESHOLD_BYTES = 1024;

function pickEncoding(acceptEncoding: string | string[] | undefined): 'br' | 'gzip' | 'deflate' | undefined {
  const header = Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : (acceptEncoding ?? '');
  // Brotli first: smaller than gzip, and what browsers prefer when offered.
  if (/(?:^|,)\s*br\s*(?:;|,|$)/i.test(header)) return 'br';
  // Order of preference, not the client's — gzip is at least as well
  // supported as deflate and typically compresses slightly better, so it
  // wins when a client (correctly) advertises both with no explicit q-values.
  if (/(?:^|,)\s*gzip\s*(?:;|,|$)/i.test(header)) return 'gzip';
  if (/(?:^|,)\s*deflate\s*(?:;|,|$)/i.test(header)) return 'deflate';
  return undefined;
}

/**
 * Write a streamed CSV or NDJSON body with backpressure, gzipped when the client allows.
 *
 * No Content-Length — the size is unknown until the last page — so Node uses
 * chunked transfer. HEAD gets the headers a GET would, without reading the
 * store at all: scanning a large export to answer a HEAD would defeat its point.
 */
async function sendStream(
  res: ServerResponse,
  csv: StreamedCsv,
  headOnly: boolean,
  acceptEncoding: string | string[] | undefined,
): Promise<void> {
  // Opened before any header is written, so a store failure is still a clean 500.
  const chunks = headOnly ? undefined : await csv.open();
  const encoding = pickEncoding(acceptEncoding);

  res.writeHead(200, {
    'Content-Type': csv.contentType ?? 'text/csv; charset=utf-8',
    ...(csv.filename ? { 'Content-Disposition': `attachment; filename="${csv.filename}"` } : {}),
    ...(encoding ? { 'Content-Encoding': encoding } : {}),
    Vary: varyHeader(res, 'Accept, Accept-Encoding'),
    'Cache-Control': 'no-store',
  });
  if (!chunks) {
    res.end();
    return;
  }

  const source = Readable.from(chunks);
  if (encoding === 'br') await pipeline(source, createBrotliCompress(), res);
  else if (encoding === 'gzip') await pipeline(source, createGzip(), res);
  else if (encoding === 'deflate') await pipeline(source, createDeflate(), res);
  else await pipeline(source, res);
}

const PRETTY_TRUE = new Set(['1', 'true']);
const PRETTY_FALSE = new Set(['0', 'false', '']);

/** `?pretty=1|true` indents the JSON body (#448); `0`, `false` or absent keeps it compact. */
function parsePretty(params: URLSearchParams): boolean {
  const raw = params.get('pretty');
  if (raw === null) return false;
  const value = raw.trim().toLowerCase();
  if (PRETTY_TRUE.has(value)) return true;
  if (PRETTY_FALSE.has(value)) return false;
  throw ApiError.badRequest(`"pretty" must be 1, true, 0 or false, got "${raw}".`, 'pretty');
}

/**
 * RFC 8288 `Link` headers for a paginated body (#447): `rel="next"` from
 * `nextCursor`, and `rel="prev"` from `prevCursor` (which pages with
 * `direction=backward`). The target is the request's own URL with only the
 * cursor and direction replaced, so every filter carries over. It is a
 * relative reference, resolved against the request URL, so a proxy's host or
 * scheme never has to be guessed.
 */
export function paginationLinks(url: URL, body: unknown): string | undefined {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const { nextCursor, prevCursor } = body as { nextCursor?: unknown; prevCursor?: unknown };
  const link = (cursor: string, backward: boolean, rel: string): string => {
    const params = new URLSearchParams(url.searchParams);
    params.set('cursor', cursor);
    if (backward) params.set('direction', 'backward');
    else params.delete('direction');
    return `<${url.pathname}?${params.toString()}>; rel="${rel}"`;
  };
  const links: string[] = [];
  if (typeof nextCursor === 'string' && nextCursor !== '') links.push(link(nextCursor, false, 'next'));
  if (typeof prevCursor === 'string' && prevCursor !== '') links.push(link(prevCursor, true, 'prev'));
  return links.length > 0 ? links.join(', ') : undefined;
}

function setPaginationLinks(res: ServerResponse, url: URL, body: unknown): void {
  const value = paginationLinks(url, body);
  if (value) res.setHeader('Link', value);
}

async function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  contentType?: string,
  headOnly = false,
  acceptEncoding?: string | string[],
  validator?: { etag: string },
  cacheControl?: string,
  pretty = false,
): Promise<void> {
  // A handler that already produced a JSON string (the OpenAPI document) passes
  // it through untouched rather than being re-serialised. Everything else is
  // compact unless the client asked for `?pretty=1` (#448).
  const payload = typeof body === 'string' ? body : pretty ? `${JSON.stringify(body, null, 2)}\n` : JSON.stringify(body);
  const rawBytes = Buffer.byteLength(payload);

  const encoding = rawBytes >= COMPRESSION_THRESHOLD_BYTES ? pickEncoding(acceptEncoding) : undefined;
  // Async, so a large page does not stall every other request on the loop.
  const compressed =
    encoding === 'br'
      ? await brotliAsync(payload)
      : encoding === 'gzip'
        ? await gzipAsync(payload)
        : encoding === 'deflate'
          ? await deflateAsync(payload)
          : undefined;

  res.writeHead(status, {
    'Content-Type': contentType ?? 'application/json; charset=utf-8',
    // Deliberately the length the body *would* have had. RFC 9110 says a HEAD
    // response carries the same Content-Length as the GET, and a client that
    // sizes a request from it would otherwise read zero.
    'Content-Length': compressed ? compressed.length : rawBytes,
    ...(encoding ? { 'Content-Encoding': encoding } : {}),
    // A cache or proxy in front of this must know the body varies by this
    // header, or it can serve a gzipped response to a client that never asked
    // for one (or vice versa).
    // Accept too: the event-list routes negotiate JSON versus CSV on it.
    Vary: varyHeader(res, 'Accept, Accept-Encoding'),
    ...(validator
      ? { ETag: validator.etag, 'Cache-Control': 'no-cache' }
      : { 'Cache-Control': status === 200 && cacheControl ? cacheControl : 'no-store' }),
  });
  res.end(headOnly ? undefined : (compressed ?? payload));
}
