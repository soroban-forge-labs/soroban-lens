#!/usr/bin/env node
/** `soroban-lens-api` — serve the query API over an indexed database. */
import { parseArgs } from 'node:util';
import {
  MemoryAdminAuditLog,
  PooledSqliteEventStore,
  SqliteAdminAuditLog,
  SqliteApiKeyStore,
  SqliteEventStore,
  createLogger,
} from '@soroban-lens/store';
import type { AdminAuditLog, ApiKeyRecord, EventStore } from '@soroban-lens/store';
import { CidrList } from './net.js';
import { startTracing } from './tracing.js';
import { ApiKeyAuthenticator } from './auth.js';
import { loadContractLabels } from './labels.js';
import { createApiServer, shutdownApiServer } from './server.js';
import { ApiMetrics, parseMetricsPort, startApiMetricsServer } from './metrics.js';

const USAGE = `
soroban-lens-api — HTTP query API over indexed Soroban events

Usage:
  soroban-lens-api [--db ./data/lens.db] [--port 8080]

Options:
  -d, --db <path>     SQLite file (default: ./data/lens.db, env LENS_DB_PATH)
  -p, --port <n>      Port to listen on (default: 8080, env LENS_API_PORT)
      --host <addr>   Bind address (default: 0.0.0.0, env LENS_API_HOST)
      --cors <origin> Access-Control-Allow-Origin (default: *, env LENS_CORS_ORIGIN)
      --shutdown-timeout <ms>
                      How long to wait for in-flight requests on SIGINT/SIGTERM
                      before dropping them (default: 10000, env LENS_SHUTDOWN_TIMEOUT_MS)
      --metrics-port <n>
                      Serve Prometheus request metrics at /metrics on this
                      separate port (default: off, env LENS_API_METRICS_PORT)
      --metrics-host <addr>
                      Bind address for the metrics port (default: 127.0.0.1,
                      env LENS_API_METRICS_HOST)
  -h, --help          Show this help.

Server timeouts (milliseconds; behind a proxy keep LENS_KEEP_ALIVE_TIMEOUT_MS above its idle timeout):
  LENS_HEADERS_TIMEOUT_MS      Time allowed to receive request headers (default 15000).
  LENS_REQUEST_TIMEOUT_MS      Time allowed to receive a whole request (default 60000).
  LENS_KEEP_ALIVE_TIMEOUT_MS   Idle keep-alive connection lifetime (default 65000).

Labels:
  LENS_CONTRACT_LABELS=<file>  JSON object of contract id to label; shown on /contracts
                               and /contracts/{id}/stats. A missing file means no labels.

Access control (all off unless set):
  LENS_NDJSON_MAX_ROWS   Most events one application/x-ndjson response carries (default 1000000).
  LENS_RATE_LIMIT_RPS    Requests per second allowed per client IP (token bucket).
  LENS_RATE_LIMIT_BURST  Bucket size (default: LENS_RATE_LIMIT_RPS, rounded up).
  LENS_API_KEYS          Comma-separated API keys; when set, requests must send
                         X-API-Key or Authorization: Bearer <key>. Entries are
                         key, name:key:scope or name:key:scope:expiry (scope read
                         or admin; expiry 2027-01-31 or an ISO-8601 time).
  LENS_API_KEY_EXPIRY_WARNING_DAYS  Warn about keys expiring within this many
                         days, at startup and in GET /admin/keys (default 14).
  LENS_MAX_BODY_BYTES    Largest POST body accepted, in bytes; larger gets 413
                         (default 102400, i.e. 100 KiB).
  LENS_TRUST_PROXY       1 to read the client IP from X-Forwarded-For from any peer.
                         Prefer LENS_TRUSTED_PROXIES.
  LENS_TRUSTED_PROXIES   Proxies allowed to set X-Forwarded-For: IPs, CIDRs or
                         loopback/private/linklocal, comma-separated. The header
                         is ignored from every other peer.
  LENS_ADMIN_ALLOWLIST   Networks allowed to reach admin routes (/webhooks,
                         /admin/*), as above. Everyone else gets 403.
  Keys created with 'lens keys create' are stored hashed in the database and
  picked up every 30s; LENS_API_KEYS still works alongside them.

Tracing (off unless the standard OpenTelemetry variables are set):
  OTEL_EXPORTER_OTLP_ENDPOINT    e.g. http://jaeger:4318. Turns tracing on.
  OTEL_TRACES_EXPORTER=otlp      Also turns it on (endpoint defaults to localhost:4318).
  OTEL_SERVICE_NAME              Default soroban-lens-api.
  Needs: npm install @opentelemetry/api @opentelemetry/sdk-node

Slow and timed-out requests:
  LENS_SLOW_REQUEST_MS   Log at warn, with route, query and request id, any request slower
                         than this many ms (default 1000, 0 to turn off).
  LENS_QUERY_TIMEOUT_MS  Answer 504 (problem+json) when a request's query runs longer than
                         this many ms (default: off).

Deprecation of unversioned routes:
  LENS_SUNSET_DATE       Date the unversioned routes go away (e.g. 2027-06-30). Sent as
                         the Sunset header; every unversioned route already sends
                         Deprecation and a Link to its /v1 equivalent.

Performance:
  LENS_READ_POOL_SIZE   Worker threads serving store reads (default 2, 0 to
                        disable). node:sqlite is synchronous, so without a pool
                        one slow search blocks every other request.

Optional features (both off by default):
  LENS_GRAPHQL=1                 Serve GraphQL at /graphql.
  LENS_GRAPHQL_MAX_DEPTH=<n>     Deepest query allowed (default 8).
  LENS_GRAPHQL_MAX_COMPLEXITY=<n> Highest estimated query cost (default 5000).
  LENS_GRAPHQL_MAX_QUERY_LENGTH=<n> Longest query document, in characters (default 10000).
  LENS_WEBHOOKS=1                Serve webhook subscriptions at /webhooks.
  LENS_WEBHOOKS_TOKEN=<secret>   Require this bearer token on /webhooks (recommended).
  LENS_WEBHOOKS_ALLOW_PRIVATE=1  Allow loopback/private targets. Development only.
`;

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    db: { type: 'string', short: 'd' },
    port: { type: 'string', short: 'p' },
    host: { type: 'string' },
    cors: { type: 'string' },
    'shutdown-timeout': { type: 'string' },
    'metrics-port': { type: 'string' },
    'metrics-host': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}

const log = createLogger({ prefix: '[api]' });

const dbPath = values.db ?? process.env.LENS_DB_PATH ?? './data/lens.db';
const rawPort = values.port ?? process.env.LENS_API_PORT ?? '8080';
const port = Number(rawPort);
if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65535) {
  process.stderr.write(`soroban-lens-api: --port must be an integer from 1 to 65535, got "${rawPort}".\n`);
  process.exit(2);
}
const host = values.host ?? process.env.LENS_API_HOST ?? '0.0.0.0';

let metricsPort: number | undefined;
try {
  metricsPort = parseMetricsPort(values['metrics-port'] ?? process.env.LENS_API_METRICS_PORT);
} catch (error) {
  process.stderr.write(`soroban-lens-api: ${error instanceof Error ? error.message : String(error)}.
`);
  process.exit(2);
}
const metricsHost = values['metrics-host'] ?? process.env.LENS_API_METRICS_HOST ?? '127.0.0.1';
// Only collected when it will be served: off by default, like the indexer's.
const metrics = metricsPort !== undefined ? new ApiMetrics() : undefined;

const shutdownTimeoutMs = Number(
  values['shutdown-timeout'] ?? process.env.LENS_SHUTDOWN_TIMEOUT_MS ?? 10_000,
);

const rateLimit = parseRateLimit();

/** A CIDR list setting, or exit naming the bad entry. */
function envCidrs(name: string): CidrList | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  try {
    return CidrList.parse(raw);
  } catch (error) {
    log.error('config', `${name}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
const trustedProxies = envCidrs('LENS_TRUSTED_PROXIES');
const adminAllowlist = envCidrs('LENS_ADMIN_ALLOWLIST');

/**
 * Hashed keys from the database (#453). A database still below schema v13 has
 * no table: that only means no stored keys yet, so it is not an error.
 */
let keyStore: SqliteApiKeyStore | undefined;
try {
  keyStore = new SqliteApiKeyStore(dbPath, { readOnly: true });
} catch {
  keyStore = undefined;
}
const loadStoredApiKeys = keyStore ? (): ApiKeyRecord[] => (keyStore as SqliteApiKeyStore).activeRecords() : undefined;

let tracing: Awaited<ReturnType<typeof startTracing>>;
try {
  tracing = await startTracing(process.env);
} catch (error) {
  log.error('config', error instanceof Error ? error.message : String(error));
  process.exit(1);
}
if (tracing) log.info('tracing', `OpenTelemetry tracing on (service ${process.env.OTEL_SERVICE_NAME})`);
const apiKeys = (process.env.LENS_API_KEYS ?? '')
  .split(',')
  .map((key) => key.trim())
  .filter((key) => key !== '');

function parseRateLimit(): { requestsPerSecond: number; burst?: number } | undefined {
  const rawRate = process.env.LENS_RATE_LIMIT_RPS;
  if (rawRate === undefined || rawRate.trim() === '') return undefined;
  const requestsPerSecond = Number(rawRate);
  if (!Number.isFinite(requestsPerSecond) || requestsPerSecond <= 0) {
    log.error('config', `LENS_RATE_LIMIT_RPS must be a positive number, got "${rawRate}".`);
    process.exit(1);
  }
  const rawBurst = process.env.LENS_RATE_LIMIT_BURST;
  if (rawBurst === undefined || rawBurst.trim() === '') return { requestsPerSecond };
  const burst = Number(rawBurst);
  if (!Number.isFinite(burst) || burst < 1) {
    log.error('config', `LENS_RATE_LIMIT_BURST must be at least 1, got "${rawBurst}".`);
    process.exit(1);
  }
  return { requestsPerSecond, burst };
}

const timeouts = {
  headersTimeoutMs: envInt('LENS_HEADERS_TIMEOUT_MS') ?? 15_000,
  requestTimeoutMs: envInt('LENS_REQUEST_TIMEOUT_MS') ?? 60_000,
  keepAliveTimeoutMs: envInt('LENS_KEEP_ALIVE_TIMEOUT_MS') ?? 65_000,
};
if (timeouts.headersTimeoutMs > timeouts.requestTimeoutMs) {
  log.error('config', 'LENS_HEADERS_TIMEOUT_MS must not exceed LENS_REQUEST_TIMEOUT_MS.');
  process.exit(1);
}

let contractLabels: Record<string, string>;
try {
  contractLabels = loadContractLabels(process.env.LENS_CONTRACT_LABELS);
} catch (err) {
  log.error('config', (err as Error).message);
  process.exit(1);
}


/**
 * Worker threads serving reads (#159). `node:sqlite` is synchronous, so
 * without a pool a full-text search or a `COUNT(*)` holds this thread and
 * every other in-flight request waits behind it. 0 restores that behaviour.
 */
function parseReadPoolSize(): number {
  const raw = process.env.LENS_READ_POOL_SIZE;
  if (raw === undefined || raw.trim() === '') return 2;
  const size = Number(raw);
  if (!Number.isInteger(size) || size < 0) {
    log.error('config', `LENS_READ_POOL_SIZE must be a non-negative integer, got "${raw}".`);
    process.exit(1);
  }
  return size;
}

const readPoolSize = parseReadPoolSize();

/** A non-negative integer of milliseconds from the environment, or undefined when unset. */
function envMs(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    log.error('config', `${name} must be a non-negative integer number of milliseconds, got "${raw}".`);
    process.exit(1);
  }
  return value;
}
const slowRequestMs = envMs('LENS_SLOW_REQUEST_MS');
const queryTimeoutMs = envMs('LENS_QUERY_TIMEOUT_MS');
const sunsetDate = process.env.LENS_SUNSET_DATE?.trim();
if (sunsetDate && Number.isNaN(Date.parse(sunsetDate))) {
  log.error('config', `LENS_SUNSET_DATE must be a date such as 2027-06-30, got "${sunsetDate}".`);
  process.exit(1);
}
// Read-only either way: the API never writes, and a bug in it should not be
// able to.
const storeOptions = { path: dbPath, log, readOnly: true } as const;
let store: EventStore;
try {
  store =
    readPoolSize > 0
      ? await PooledSqliteEventStore.open({ ...storeOptions, poolSize: readPoolSize })
      : new SqliteEventStore(storeOptions);
} catch (error) {
  log.error('config', `could not open ${dbPath}: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

/** A positive integer from the environment, or undefined when unset or unusable. */
function envInt(name: string): number | undefined {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}
const graphqlMaxDepth = envInt('LENS_GRAPHQL_MAX_DEPTH');
const graphqlMaxComplexity = envInt('LENS_GRAPHQL_MAX_COMPLEXITY');
const graphqlMaxQueryLength = envInt('LENS_GRAPHQL_MAX_QUERY_LENGTH');
const webhookToken = process.env.LENS_WEBHOOKS_TOKEN;

const maxBodyRaw = process.env.LENS_MAX_BODY_BYTES;
const maxBodyBytes = envInt('LENS_MAX_BODY_BYTES');
if (maxBodyRaw !== undefined && maxBodyRaw.trim() !== '' && maxBodyBytes === undefined) {
  log.error('config', `LENS_MAX_BODY_BYTES must be a positive integer, got "${maxBodyRaw}".`);
  process.exit(1);
}

// #452: refuse an unreadable expiry at startup, and say which keys are about to stop working.
const warningDays = envInt('LENS_API_KEY_EXPIRY_WARNING_DAYS') ?? 14;
const apiKeyOptions = { expiryWarningMs: warningDays * 24 * 60 * 60 * 1000 };
try {
  const keys = new ApiKeyAuthenticator(apiKeys, apiKeyOptions);
  for (const key of keys.list()) {
    if (key.expired) {
      log.warn('api_key_expired', `API key "${key.name}" expired at ${key.expiresAt}; requests using it are refused.`, { name: key.name });
    } else if (key.expiringSoon) {
      log.warn('api_key_expiring', `API key "${key.name}" expires at ${key.expiresAt}.`, { name: key.name, expiresAt: key.expiresAt ?? undefined });
    }
  }
} catch (error) {
  log.error('config', `LENS_API_KEYS: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

// #451: admin actions go to the admin_audit_log table of the same database,
// through the API's one narrow writer. On a database the indexer has not yet
// migrated to v13 they are kept in memory, with a warning, rather than lost.
let auditLog: AdminAuditLog;
try {
  auditLog = new SqliteAdminAuditLog(dbPath);
} catch (error) {
  log.warn(
    'audit_log',
    `admin actions will be kept in memory only: ${error instanceof Error ? error.message : String(error)}`,
  );
  auditLog = new MemoryAdminAuditLog();
}

const server = createApiServer({
  store,
  timeouts,
  contractLabels,
  ...(rateLimit ? { rateLimit } : {}),
  ...(apiKeys.length > 0 ? { apiKeys } : {}),
  ...(envInt('LENS_NDJSON_MAX_ROWS') ? { ndjsonMaxRows: envInt('LENS_NDJSON_MAX_ROWS') as number } : {}),
  trustProxy: ['1', 'true'].includes((process.env.LENS_TRUST_PROXY ?? '').toLowerCase()),
  ...(trustedProxies ? { trustedProxies } : {}),
  ...(adminAllowlist ? { adminAllowlist } : {}),
  ...(loadStoredApiKeys ? { loadStoredApiKeys } : {}),
  ...(tracing ? { tracer: tracing.tracer } : {}),
  network: process.env.LENS_NETWORK ?? 'testnet',
  ...(values.cors ?? process.env.LENS_CORS_ORIGIN
    ? { corsOrigin: values.cors ?? (process.env.LENS_CORS_ORIGIN as string) }
    : {}),
  log,
  ...(slowRequestMs !== undefined ? { slowRequestMs } : {}),
  ...(queryTimeoutMs ? { queryTimeoutMs } : {}),
  ...(sunsetDate ? { sunsetDate } : {}),
  ...(metrics ? { metrics } : {}),
  ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
  auditLog,
  apiKeyOptions,
  graphql: {
    enabled: process.env.LENS_GRAPHQL === '1',
    ...(graphqlMaxDepth !== undefined ? { maxDepth: graphqlMaxDepth } : {}),
    ...(graphqlMaxComplexity !== undefined ? { maxComplexity: graphqlMaxComplexity } : {}),
    ...(graphqlMaxQueryLength !== undefined ? { maxQueryLength: graphqlMaxQueryLength } : {}),
  },
  webhooks: {
    enabled: process.env.LENS_WEBHOOKS === '1',
    allowPrivateNetworks: process.env.LENS_WEBHOOKS_ALLOW_PRIVATE === '1',
    ...(webhookToken ? { authToken: webhookToken } : {}),
  },
  stream: {
    ...(envInt('LENS_STREAM_MAX_PER_CLIENT') ? { maxStreamsPerClient: envInt('LENS_STREAM_MAX_PER_CLIENT') as number } : {}),
    ...(envInt('LENS_STREAM_MAX_TOTAL') ? { maxStreams: envInt('LENS_STREAM_MAX_TOTAL') as number } : {}),
  },
});

server.listen(port, host, () => {
  log.info('listening', `listening on http://${host}:${port} (db: ${dbPath})`, { host, port, dbPath });
  log.info('listening', `openapi: http://${host}:${port}/openapi.json`);
  log.info(
    'read_pool',
    readPoolSize > 0
      ? `store reads run on ${readPoolSize} worker thread(s)`
      : 'store reads run on the request thread (LENS_READ_POOL_SIZE=0)',
    { readPoolSize },
  );
});

const metricsServer =
  metrics && metricsPort !== undefined
    ? await startApiMetricsServer(metrics, metricsPort, metricsHost).catch((error: unknown) => {
        log.error('config', `metrics port ${metricsHost}:${metricsPort} could not be bound: ${String(error)}`);
        process.exit(1);
      })
    : undefined;
if (metricsServer) {
  log.info('listening', `metrics: http://${metricsHost}:${metricsPort}/metrics`, { metricsHost, metricsPort });
}

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('shutdown', `${signal}, draining in-flight requests`, { signal, shutdownTimeoutMs });
    // Close the store only after the server has drained, so a request being
    // served never has the database closed out from under it.
    void shutdownApiServer(server, { timeoutMs: shutdownTimeoutMs })
      .then(async ({ forced }) => {
        if (forced) log.warn('shutdown', 'timed out waiting for in-flight requests; dropped them');
        metricsServer?.close();
        await keyStore?.close();
        await tracing?.shutdown().catch(() => undefined);
        return Promise.all([store.close(), auditLog.close()]);
      })
      .finally(() => process.exit(0));
  });
}
