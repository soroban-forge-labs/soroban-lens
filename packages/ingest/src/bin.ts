#!/usr/bin/env node
/**
 * `soroban-lens-ingest` — Module 1's standalone deliverable.
 *
 * Given a contract id and an RPC URL, streams raw events to stdout as NDJSON
 * (one JSON object per line), which pipes cleanly into jq or into Module 2.
 */
import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { LensRpcClient } from './rpc-client.js';
import { parseMaxRequestsPerSecond } from './rate-limit.js';
import { parseLogLevel } from './request-log.js';
import { EventPoller } from './poller.js';
import { FileCursorStore, MemoryCursorStore } from './cursor.js';
import { resolveNetwork, NETWORKS } from './networks.js';
import type { EventType } from './types.js';
import { IngestMetrics } from './metrics.js';
import { startMetricsServer, closeMetricsServer, parseMetricsPort } from './metrics-server.js';
import { loadContractIdsFromFile, ContractFileParseError } from './contract-id.js';
import { FileFactoryChildStore, MemoryFactoryChildStore, parseFactorySpecs, type FactoryConfig } from './factory.js';
import {
  parseTopicFilters,
  parseEventType,
  parseEndLedger,
  validateEndLedgerRange,
} from './topics.js';
import { parseShard, shardFor, filterByShard } from './shard.js';

/** Parse repeated `--rpc-header 'Name: value'` flags and LENS_RPC_HEADERS. */
function parseHeaders(flags: string[] | undefined, env: string | undefined): Record<string, string> {
  const raw = [...(env ? env.split(',') : []), ...(flags ?? [])];
  const headers: Record<string, string> = {};
  for (const entry of raw) {
    const text = entry.trim();
    if (text === '') continue;
    const split = text.indexOf(':');
    if (split <= 0) {
      // Never echo the entry itself — it is most likely a bare API key.
      throw new Error("--rpc-header expects 'Name: value'");
    }
    const name = text.slice(0, split).trim();
    const value = text.slice(split + 1).trim();
    if (name === '' || value === '') throw new Error("--rpc-header expects 'Name: value'");
    headers[name] = value;
  }
  return headers;
}

import { StartDateError, findStartLedger, parseStartDate, rpcLedgerCloseTimes } from './start-date.js';

/** Header names only. Values authenticate to a paid provider. */
function redactHeaders(headers: Record<string, string>): string {
  return Object.keys(headers)
    .map((name) => `${name}: <redacted>`)
    .join(', ');
}

/** A CLI/env number, dropped rather than passed through as NaN. */
function numeric<K extends string>(key: K, raw: string | undefined): Partial<Record<K, number>> {
  if (raw === undefined || raw.trim() === '') return {};
  const value = Number(raw);
  return Number.isFinite(value) ? ({ [key]: value } as Record<K, number>) : {};
}

/** Validate CLI numbers before they can be passed to the poller or RPC client. */
function parseNumericFlag(
  flag: string,
  raw: string | undefined,
  min: number,
  max = Infinity,
): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    const range = max === Infinity ? `at least ${min}` : `between ${min} and ${max}`;
    throw new Error(`error: ${flag} must be an integer ${range}, got "${raw}"`);
  }
  return value;
}

const USAGE = `
soroban-lens-ingest — stream Soroban contract events as NDJSON

Usage:
  soroban-lens-ingest --contract <C...> [options]

Options:
  -c, --contract <id>      Contract id to watch. Repeatable (max 5 per RPC filter).
                           Optional with --topic: without one, matching events
                           from every contract are read (busy on mainnet).
      --contracts-file <path>  Load contract ids from a file (one per line, # comments allowed).
                           Merged with any -c flags; duplicates silently dropped.
  -n, --network <name>     ${Object.keys(NETWORKS).join(' | ')}  (default: testnet)
  -r, --rpc-url <url>      Override the network's RPC URL. The node's passphrase
                           must match --network, or the run fails before indexing.
      --start-ledger <n>   First ledger to read when no cursor is stored.
      --start-date <date>  Or the first ledger closed at or after this ISO 8601 date
                           (2026-03-01, 2026-03-01T09:30:00Z), found with getLedgers.
                           (env LENS_START_DATE)
      --page-size <n>      Events per RPC page, 1-10000 (default: 200).
      --poll-interval <ms> Wait after catching up to the tip (default: 2000).
      --poll-max-interval <ms> Maximum idle wait after repeated empty polls (default: 30000).
      --stalled-threshold <ms> Warn if the RPC tip does not advance (default: 60000).
      --end-ledger <n>     Last ledger to read. Exits cleanly once passed.
      --type <kind>        contract | system (default: contract).
      --factory <spec>     Follow contracts a factory deploys: <factory id>:<topic>:<field>,
                           e.g. C…:sym:pair_created:pair. field is value, topic[N] or a
                           map key. Repeatable. Children are kept in the cursor dir.
      --topic <seg>        Server-side topic filter segment: a base64 ScVal, or
                           '*' to match any value in that position. Repeatable,
                           positional, at most 4 — the RPC matches a prefix of
                           at most 4 segments, though events may carry more.
      --rpc-header <h>     'Name: value' header for the RPC. Repeatable.
                           Values are redacted in all output.
      --rpc-ca-file <path> PEM file with extra CA certificate(s) for the RPC
                           (e.g. a private node behind an internal CA).
      --rpc-request-timeout-ms <ms>  Abort a single RPC request after this long
                           (default: 30000). Counts as a retryable error.
      --summary-interval-ms <ms>  Log one summary line per stream every N ms
                           (default: 60000; 0 disables).
      --retry-attempts <n> Total RPC attempts including the first (default: 5).
      --retry-base-delay <ms>  First retry delay (default: 250).
      --retry-max-delay <ms>   Ceiling on any one retry delay (default: 30000).
      --max-rps <n>        Cap on RPC requests per second across every contract
                           stream; requests over it wait (default: no cap).
      --log-level <level>  info | debug. debug logs each getEvents page's latency,
                           event count and ledger range (default: info).
      --cursor-dir <path>  Where to persist resume state (default: ./data).
      --no-resume          Ignore and do not write any stored cursor.
      --once               Exit once caught up to the current tip.
      --max-events <n>     Exit after emitting this many events.
      --max-batch-bytes <n> Flush a batch once its raw XDR size reaches this many
                           bytes (default: 1048576, i.e. 1 MiB).
      --metrics-port <n>   Enable /metrics (typically 9090; disabled by default).
      --metrics-host <ip>  Bind address (default: 127.0.0.1).
      --shard <N/M>        Only watch contracts whose stable hash mod M equals N
                           (0 <= N < M). Run M processes with N=0..M-1 to spread
                           decoding across cores.
  -h, --help               Show this help.

Environment:
  LENS_NETWORK, LENS_RPC_URL, LENS_CONTRACT_IDS (comma separated), LENS_DATA_DIR
  LENS_POLL_INTERVAL_MS, LENS_POLL_MAX_INTERVAL_MS
  LENS_RPC_HEADERS (comma separated 'Name: value' pairs)
  LENS_FACTORIES (comma separated --factory specs)
  LENS_RPC_CA_FILE, LENS_RPC_REQUEST_TIMEOUT_MS, LENS_SUMMARY_INTERVAL_MS
  LENS_RETRY_ATTEMPTS, LENS_RETRY_BASE_DELAY_MS, LENS_RETRY_MAX_DELAY_MS
  LENS_STALLED_THRESHOLD_MS
  LENS_RPC_MAX_RPS, LENS_LOG_LEVEL
  LENS_MAX_BATCH_BYTES
  LENS_METRICS_PORT, LENS_METRICS_HOST
  HTTPS_PROXY, HTTP_PROXY, NO_PROXY (inherited from the environment for RPC requests)

Examples:
  # Testnet native XLM contract, 20 events, then exit
  soroban-lens-ingest -c CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC \\
    --max-events 20 --no-resume | jq -c '{ledger, id, txHash}'
`;

async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      contract: { type: 'string', short: 'c', multiple: true },
      'contracts-file': { type: 'string' },
      network: { type: 'string', short: 'n' },
      'rpc-url': { type: 'string', short: 'r' },
      'start-ledger': { type: 'string' },
      'start-date': { type: 'string' },
      'page-size': { type: 'string' },
      'poll-interval': { type: 'string' },
      'poll-max-interval': { type: 'string' },
      'stalled-threshold': { type: 'string' },
      'end-ledger': { type: 'string' },
      type: { type: 'string' },
      topic: { type: 'string', multiple: true },
      topics: { type: 'string', multiple: true },
      factory: { type: 'string', multiple: true },
      'rpc-header': { type: 'string', multiple: true },
      'rpc-ca-file': { type: 'string' },
      'rpc-request-timeout-ms': { type: 'string' },
      'summary-interval-ms': { type: 'string' },
      'retry-attempts': { type: 'string' },
      'retry-base-delay': { type: 'string' },
      'retry-max-delay': { type: 'string' },
      'max-rps': { type: 'string' },
      'log-level': { type: 'string' },
      'cursor-dir': { type: 'string' },
      'no-resume': { type: 'boolean' },
      once: { type: 'boolean' },
      'max-events': { type: 'string' },
      'max-batch-bytes': { type: 'string' },
      'metrics-port': { type: 'string' },
      'metrics-host': { type: 'string' },
      shard: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: false,
  });

  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  let startLedger: number | undefined;
  let endLedger: number | undefined;
  let pageSize: number | undefined;
  let pollInterval: number | undefined;
  let maxPollInterval: number | undefined;
  let maxEvents: number | undefined;
  let maxBatchBytes: number | undefined;
  let rpcRequestTimeoutMs: number | undefined;
  let summaryIntervalMs: number | undefined;
  try {
    startLedger = parseNumericFlag('--start-ledger', values['start-ledger'], 1);
    endLedger = parseEndLedger(values['end-ledger']);
    pageSize = parseNumericFlag('--page-size', values['page-size'], 1, 10_000);
    pollInterval = parseNumericFlag('--poll-interval', values['poll-interval'], 0);
    maxPollInterval = parseNumericFlag(
      '--poll-max-interval',
      values['poll-max-interval'] ?? process.env.LENS_POLL_MAX_INTERVAL_MS,
      0,
    );
    maxEvents = parseNumericFlag('--max-events', values['max-events'], 1);
    maxBatchBytes = parseNumericFlag(
      '--max-batch-bytes',
      values['max-batch-bytes'] ?? process.env.LENS_MAX_BATCH_BYTES,
      1,
    );
    rpcRequestTimeoutMs = parseNumericFlag(
      '--rpc-request-timeout-ms',
      values['rpc-request-timeout-ms'] ?? process.env.LENS_RPC_REQUEST_TIMEOUT_MS,
      1,
    );
    summaryIntervalMs = parseNumericFlag(
      '--summary-interval-ms',
      values['summary-interval-ms'] ?? process.env.LENS_SUMMARY_INTERVAL_MS,
      0,
    );
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  // Load contract ids from --contracts-file (if given) and merge with -c flags.
  // File ids come first; -c ids are appended, then duplicates are dropped.
  const loadContractIds = async (): Promise<string[]> => {
    if (values['contracts-file'] !== undefined) {
      const fileIds = await loadContractIdsFromFile(values['contracts-file']);
      const seen = new Set<string>(fileIds);
      const merged = [...fileIds];
      for (const id of values.contract ?? []) {
        if (!seen.has(id)) {
          seen.add(id);
          merged.push(id);
        }
      }
      return merged;
    }
    return (
      values.contract ??
      (process.env.LENS_CONTRACT_IDS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    );
  };

  let contractIds: string[];
  try {
    contractIds = await loadContractIds();
  } catch (error) {
    if (error instanceof ContractFileParseError) {
      process.stderr.write(`error: ${error.message}\n`);
      return 2;
    }
    throw error;
  }

  if (contractIds.length === 0) {
    process.stderr.write('error: at least one --contract is required\n');
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }

  // Shard assignment: keep only contracts whose stable hash mod M equals N.
  let shard: { index: number; count: number } | undefined;
  if (values.shard !== undefined) {
    try {
      shard = parseShard(values.shard);
    } catch (error) {
      process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
    contractIds = filterByShard(contractIds, shard);
    if (contractIds.length === 0) {
      process.stderr.write(
        `[ingest] shard ${shard.index}/${shard.count}: no contracts assigned; exiting\n`,
      );
      return 0;
    }
  }

  const network = resolveNetwork(
    values.network ?? process.env.LENS_NETWORK ?? 'testnet',
    values['rpc-url'] ?? process.env.LENS_RPC_URL,
  );

  let eventType: EventType;
  let topics: string[][] | undefined;
  let factories: FactoryConfig[];
  try {
    eventType = parseEventType(values.type);
    topics = parseTopicFilters(values.topic, values.topics);
    factories = values.factory && values.factory.length > 0
      ? parseFactorySpecs(values.factory.join(','))
      : parseFactorySpecs(process.env.LENS_FACTORIES);
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  // A topic filter alone may define the stream (#356): every contract's
  // matching events. With neither, the stream would be the whole network.
  if (contractIds.length === 0 && !topics) {
    process.stderr.write('error: at least one --contract is required, or a --topic filter to read every contract\n');
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  if (contractIds.length === 0 && network.name === 'mainnet') {
    process.stderr.write(
      '[ingest] warning: no --contract, so every mainnet contract matching the topic filter is read. ' +
        'Common topics such as transfer produce a very large volume.\n',
    );
  }

  let headers: Record<string, string>;
  try {
    headers = parseHeaders(values['rpc-header'], process.env.LENS_RPC_HEADERS);
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  try {
    validateEndLedgerRange(endLedger, startLedger, values['no-resume'] === true);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  const retry = {
    ...numeric('attempts', values['retry-attempts'] ?? process.env.LENS_RETRY_ATTEMPTS),
    ...numeric('baseDelayMs', values['retry-base-delay'] ?? process.env.LENS_RETRY_BASE_DELAY_MS),
    ...numeric('maxDelayMs', values['retry-max-delay'] ?? process.env.LENS_RETRY_MAX_DELAY_MS),
  };

  let maxRequestsPerSecond: number | undefined;
  let logLevel: ReturnType<typeof parseLogLevel>;
  try {
    maxRequestsPerSecond = parseMaxRequestsPerSecond(values['max-rps'] ?? process.env.LENS_RPC_MAX_RPS);
    logLevel = parseLogLevel(values['log-level'] ?? process.env.LENS_LOG_LEVEL);
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  const caFile = values['rpc-ca-file'] ?? process.env.LENS_RPC_CA_FILE;

  const port = parseMetricsPort(values['metrics-port'] ?? process.env.LENS_METRICS_PORT);
  const metrics = new IngestMetrics();
  const client = new LensRpcClient({
    metrics,
    // Ledgers or close times going backwards within a page (#354).
    onWarning: (m) => process.stderr.write(`[ingest] warning: ${m}\n`),
    rpcUrl: network.rpcUrl,
    // One limit for every contract stream, not one per stream (#348).
    ...(maxRequestsPerSecond !== undefined ? { maxRequestsPerSecond } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(caFile !== undefined && caFile.trim() !== '' ? { caFile } : {}),
    ...(rpcRequestTimeoutMs !== undefined ? { requestTimeoutMs: rpcRequestTimeoutMs } : {}),
    retry: {
      ...retry,
      onRetry: (attempt, delay, error) =>
        process.stderr.write(
          `[ingest] retry ${attempt} in ${delay}ms: ${error instanceof Error ? error.message : String(error)}\n`,
        ),
    },
  });

  const dataDir = values['cursor-dir'] ?? process.env.LENS_DATA_DIR ?? './data';
  const cursors = values['no-resume'] ? new MemoryCursorStore() : new FileCursorStore(dataDir);

  // #362: a start date becomes a ledger by binary search over getLedgers close
  // times, before anything is read; it only places streams with no cursor yet.
  const startDate = values['start-date'] ?? process.env.LENS_START_DATE;
  if (startDate !== undefined && startDate.trim() !== '') {
    try {
      if (startLedger !== undefined) throw new StartDateError('use either --start-date or --start-ledger, not both');
      const found = await findStartLedger(
        rpcLedgerCloseTimes({ rpcUrl: network.rpcUrl, ...(Object.keys(headers).length > 0 ? { headers } : {}), retry }),
        parseStartDate(startDate),
      );
      startLedger = found.ledger;
      process.stderr.write(
        `[ingest] start date ${startDate} is ledger ${found.ledger} (closed ${new Date(found.closeTime * 1000).toISOString()}), ` +
          `found in ${found.lookups} lookups\n`,
      );
    } catch (error) {
      if (!(error instanceof StartDateError)) throw error;
      process.stderr.write(`error: ${error.message}\n`);
      return 2;
    }
    try {
      validateEndLedgerRange(endLedger, startLedger, values['no-resume'] === true);
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
  }

  const abortController = new AbortController();
  let shutdownRequested = false;
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (shutdownRequested) process.exit(1);
    shutdownRequested = true;
    process.stderr.write(`[ingest] received ${signal}; finishing current batch\n`);
    abortController.abort();
  };
  const onSigint = (): void => handleSignal('SIGINT');
  const onSigterm = (): void => handleSignal('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  // SIGHUP reloads the contract list: diff the configured ids against the
  // running streams and only start/stop what changed.
  let activeContractIds = [...contractIds];
  const onSighup = (): void => {
    void (async () => {
      let nextIds: string[];
      try {
        nextIds = await loadContractIds();
      } catch (error) {
        process.stderr.write(
          `[ingest] SIGHUP reload failed: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        return;
      }
      if (nextIds.length === 0) {
        process.stderr.write('[ingest] SIGHUP reload ignored: contract list is empty\n');
        return;
      }
      const previous = new Set(activeContractIds);
      const next = new Set(nextIds);
      const added = nextIds.filter((id) => !previous.has(id));
      const removed = activeContractIds.filter((id) => !next.has(id));
      if (added.length === 0 && removed.length === 0) {
        process.stderr.write('[ingest] SIGHUP reload: no contract changes\n');
        return;
      }
      activeContractIds = nextIds;
      poller.updateContractIds(nextIds);
      process.stderr.write(
        `[ingest] SIGHUP reload: added=[${added.join(', ')}] removed=[${removed.join(', ')}]` +
          ` unchanged=${nextIds.length - added.length}\n`,
      );
    })();
  };
  process.on('SIGHUP', onSighup);

  const poller = new EventPoller(
    {
      contractIds,
      eventType,
      // Refuse to index the wrong network (#139): a mismatch fails before the
      // first getEvents call rather than mislabelling every stored event.
      networkPassphrase: network.networkPassphrase,
      ...(topics ? { topics } : {}),
      ...(endLedger !== undefined ? { endLedger } : {}),
      ...(startLedger !== undefined ? { startLedger } : {}),
      ...(pageSize !== undefined ? { pageSize } : {}),
      ...(maxBatchBytes !== undefined ? { maxBatchBytes } : {}),
      ...(pollInterval !== undefined ? { pollIntervalMs: pollInterval } : {}),
      ...(maxPollInterval !== undefined ? { maxPollIntervalMs: maxPollInterval } : {}),
      ...(summaryIntervalMs !== undefined ? { summaryIntervalMs } : {}),
      ...numeric('stalledThresholdMs', values['stalled-threshold'] ?? process.env.LENS_STALLED_THRESHOLD_MS),
    },
    {
      client,
      cursors,
      ...(factories.length > 0
        ? {
            factories,
            factoryChildren: values['no-resume']
              ? new MemoryFactoryChildStore()
              : new FileFactoryChildStore(join(dataDir, 'factory-children.json')),
          }
        : {}),
      metrics,
      signal: abortController.signal,
      log: (m) => process.stderr.write(`[ingest] ${m}\n`),
      ...(logLevel === 'debug' ? { debug: (m: string) => process.stderr.write(`[ingest] debug ${m}\n`) } : {}),
    },
  );

  const eventLimit = maxEvents ?? Infinity;
  let emitted = 0;

  process.stderr.write(
    `[ingest] ${network.name} ${network.rpcUrl} watching ` +
      (contractIds.length > 0 ? `${contractIds.length} contract(s)` : 'every contract') +
      (factories.length > 0 ? ` and ${factories.length} factory(ies)` : '') +
      ` type=${eventType}` +
      (topics ? ` topics=${topics.map((f) => f.join(',')).join(' | ')}` : '') +
      (endLedger !== undefined ? ` endLedger=${endLedger}` : '') +
      // Names only. A header value is a provider API key and must never reach
      // a log, a terminal scrollback or a bug report.
      (Object.keys(headers).length > 0 ? ` headers=${redactHeaders(headers)}` : '') +
      (shard !== undefined ? ` shard=${shard.index}/${shard.count}` : '') +
      '\n',
  );

  const metricsServer = port === undefined ? undefined : await startMetricsServer(
    metrics, port, values['metrics-host'] ?? process.env.LENS_METRICS_HOST ?? '127.0.0.1',
    Math.max((pollInterval ?? 2000) * 3, 1000),
  );
  try {
    for await (const batch of poller.stream()) {
      for (const event of batch.events) {
        process.stdout.write(`${JSON.stringify(event)}\n`);
        if (++emitted >= eventLimit) {
          process.stderr.write(`[ingest] reached --max-events (${eventLimit})\n`);
          return 0;
        }
      }
      if (batch.progress.reachedEndLedger) {
        process.stderr.write(`[ingest] reached --end-ledger (${endLedger})\n`);
        return 0;
      }
      if (values.once && batch.progress.caughtUp) {
        process.stderr.write(`[ingest] caught up at ledger ${batch.progress.latestLedger}\n`);
        return 0;
      }
    }
    return 0;
  } finally {
    if (metricsServer) await closeMetricsServer(metricsServer);
    if (shutdownRequested) process.stderr.write('[ingest] shutdown complete\n');
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    process.off('SIGHUP', onSighup);
  }
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    process.stderr.write(`[ingest] fatal: ${error instanceof Error ? error.stack : String(error)}\n`);
    process.exit(1);
  });
