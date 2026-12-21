/**
 * Start indexing from a date instead of a ledger (#362).
 *
 * People think "since 1 March", not "since ledger 6,124,880". `getLedgers`
 * reports each ledger's close time, and close times only go forward, so the
 * first ledger at or after a date is a binary search over the node's retention
 * window: about log2(window) lookups, 17 for a week of ledgers.
 */
import { rpc } from '@stellar/stellar-sdk';
import { withRetry, type RetryOptions } from './retry.js';

/** The date can't be turned into a ledger: unparseable, or outside what the node keeps. */
export class StartDateError extends Error {
  override readonly name = 'StartDateError';
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * An ISO 8601 date (`2026-03-01`, midnight UTC) or date-time with a zone
 * (`2026-03-01T09:30:00Z`, `2026-03-01T09:30+01:00`). A date-time without a
 * zone is refused: it would mean a different instant on every machine.
 */
export function parseStartDate(text: string): Date {
  const value = text.trim();
  if (!DATE_ONLY.test(value) && !DATE_TIME.test(value)) {
    throw new StartDateError(
      `--start-date must be an ISO 8601 date (2026-03-01) or a date-time with a zone (2026-03-01T09:30:00Z), got "${text}"`,
    );
  }
  const date = new Date(DATE_ONLY.test(value) ? `${value}T00:00:00Z` : value);
  // `new Date` rolls 2026-02-30 over to March; a real date round-trips.
  if (Number.isNaN(date.getTime()) || (DATE_ONLY.test(value) && date.toISOString().slice(0, 10) !== value)) {
    throw new StartDateError(`--start-date is not a real date: "${text}"`);
  }
  return date;
}

export interface LedgerCloseTime {
  ledger: number;
  /** Unix seconds. */
  closeTime: number;
}

/** What the search needs from a node: its retention window and one ledger's close time. */
export interface LedgerCloseTimes {
  bounds(): Promise<{ oldest: LedgerCloseTime; latest: LedgerCloseTime }>;
  closeTime(ledger: number): Promise<number>;
}

export interface StartLedger extends LedgerCloseTime {
  /** Calls made to the ledger source, bounds included. */
  lookups: number;
}

/**
 * The first ledger that closed at or after `date`.
 *
 * - Before the node's oldest ledger: an error naming the retention window,
 *   since the ledgers that matter are gone from this node.
 * - After the latest ledger but not in the future: the next ledger, which
 *   closes after now and so after the date.
 * - In the future: an error.
 */
export async function findStartLedger(
  source: LedgerCloseTimes,
  date: Date,
  now: () => number = Date.now,
): Promise<StartLedger> {
  const target = Math.ceil(date.getTime() / 1000);
  const { oldest, latest } = await source.bounds();
  let lookups = 1;
  if (target < oldest.closeTime) {
    throw new StartDateError(
      `${date.toISOString()} is before this RPC node's retention: its oldest ledger is ${oldest.ledger}, ` +
        `closed at ${isoSeconds(oldest.closeTime)}. Use a later date, a node that keeps more history, ` +
        `or --archive-url (lens index) to backfill from the history archive.`,
    );
  }
  if (target <= oldest.closeTime) return { ...oldest, lookups };
  if (target > latest.closeTime) {
    if (date.getTime() > now()) {
      throw new StartDateError(
        `${date.toISOString()} is in the future; the latest ledger is ${latest.ledger}, closed at ${isoSeconds(latest.closeTime)}`,
      );
    }
    return { ledger: latest.ledger + 1, closeTime: target, lookups };
  }
  // closeTime(lo) < target <= closeTime(hi)
  let lo = oldest.ledger;
  let hi = latest.ledger;
  let hiTime = latest.closeTime;
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const time = await source.closeTime(mid);
    lookups++;
    if (time >= target) {
      hi = mid;
      hiTime = time;
    } else {
      lo = mid;
    }
  }
  return { ledger: hi, closeTime: hiTime, lookups };
}

export interface RpcLedgerCloseTimesOptions {
  rpcUrl: string;
  headers?: Record<string, string>;
  retry?: RetryOptions;
  timeoutSeconds?: number;
}

/**
 * Close times from `getLedgers`, one ledger per call. Each ledger comes with
 * its full metadata (tens of KB), so this is for a one-off search, not for
 * reading many ledgers.
 */
export function rpcLedgerCloseTimes(options: RpcLedgerCloseTimesOptions): LedgerCloseTimes {
  const server = new rpc.Server(options.rpcUrl, {
    allowHttp: options.rpcUrl.startsWith('http://'),
    timeout: (options.timeoutSeconds ?? 30) * 1000,
    ...(options.headers ? { headers: options.headers } : {}),
  });
  const retry = options.retry ?? {};
  const getLedger = (startLedger: number) =>
    withRetry(() => server._getLedgers({ startLedger, pagination: { limit: 1 } }), retry);
  return {
    async bounds() {
      const { sequence } = await withRetry(() => server._getLatestLedger(), retry);
      // Every getLedgers response also carries the window's ends and their close times.
      const page = await getLedger(sequence);
      return {
        oldest: { ledger: page.oldestLedger, closeTime: Number(page.oldestLedgerCloseTime) },
        latest: { ledger: page.latestLedger, closeTime: Number(page.latestLedgerCloseTime) },
      };
    },
    async closeTime(ledger) {
      const page = await getLedger(ledger);
      const found = page.ledgers.find((l) => l.sequence === ledger);
      if (!found) throw new Error(`getLedgers did not return ledger ${ledger}`);
      return Number(found.ledgerCloseTime);
    },
  };
}

function isoSeconds(unix: number): string {
  return new Date(unix * 1000).toISOString().replace('.000Z', 'Z');
}
