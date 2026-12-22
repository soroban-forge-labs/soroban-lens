import type { GetEventsArgs, RpcReadClient } from './rpc-client.js';
import type { EventBatch } from './types.js';

/**
 * Wraps a read client so every `getEvents` page is logged at debug level
 * (#349): which stream asked, how long the call took, how many events came
 * back and which ledgers they cover. Slow ingestion can then be pinned on the
 * RPC node (high latency) or on the store (fast pages, slow progress).
 *
 * The latency covers the whole call, retries and rate-limit waits included,
 * since that is what the poller waits for. Per-attempt durations are on
 * /metrics as `lens_rpc_request_duration_seconds`.
 */
export function logRpcPages<C extends RpcReadClient>(
  client: C,
  debug: (message: string) => void,
  now: () => number = () => performance.now(),
): C {
  const getEvents = async (args: GetEventsArgs & { fallbackLedger?: number }): Promise<EventBatch> => {
    const started = now();
    const batch = await client.getEvents(args);
    const latencyMs = Math.round(now() - started);
    debug(
      `getEvents stream=${streamId(args)} latency_ms=${latencyMs} events=${batch.events.length} ` +
        `ledgers=${ledgerRange(args, batch)}`,
    );
    return batch;
  };
  // Everything but getEvents passes straight through, bound to the real
  // client so private fields keep working.
  return new Proxy(client, {
    get(target, property, receiver) {
      if (property === 'getEvents') return getEvents;
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * A poller stream covers one contract (`*` when unfiltered), so the
 * contract ids of the request's filters name it.
 */
function streamId(args: GetEventsArgs): string {
  const ids = args.filters.flatMap((f) => f.contractIds ?? []);
  return ids.length > 0 ? ids.join(',') : '*';
}

/**
 * The ledgers the page covered: from the first event (or the requested start
 * ledger) to the last event (or the node's tip on an empty page, which is
 * how far the scan went).
 */
function ledgerRange(args: GetEventsArgs, batch: EventBatch): string {
  const from = batch.events[0]?.ledger ?? args.startLedger;
  const to = batch.events.at(-1)?.ledger ?? batch.latestLedger;
  return `${from ?? 'cursor'}..${to}`;
}

export type LogLevel = 'info' | 'debug';

/**
 * Parse `--log-level` / `LENS_LOG_LEVEL`. Unset means `info`; only `debug`
 * turns on the per-page RPC lines (#349).
 */
export function parseLogLevel(raw: string | undefined): LogLevel {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '' || value === 'info') return 'info';
  if (value === 'debug') return 'debug';
  throw new RangeError(`log level must be info or debug, got ${raw}`);
}
