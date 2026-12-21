/**
 * `lens index --start-date` (#362): turn an ISO 8601 date into the first
 * ledger at or after it, by binary search over `getLedgers` close times, and
 * index from there. Like `--start-ledger`, it only places streams that have no
 * saved cursor yet.
 */
import {
  StartDateError,
  findStartLedger,
  parseStartDate,
  rpcLedgerCloseTimes,
  type LedgerCloseTimes,
} from '@soroban-lens/ingest';
import type { LensConfig } from './config.js';

export { StartDateError };

/**
 * Sets `config.startLedger` from `text` when given. Throws `StartDateError`
 * for a bad date, a date outside the node's retention window, or a start
 * ledger that is also set (they would disagree about where to begin).
 */
export async function applyStartDate(
  config: LensConfig,
  text: string | undefined,
  log: (message: string) => void,
  source?: LedgerCloseTimes,
): Promise<void> {
  if (text === undefined || text.trim() === '') return;
  if (config.startLedger !== undefined) {
    throw new StartDateError(
      `--start-date and --start-ledger (or LENS_START_LEDGER / startLedger) both set where indexing begins; use one`,
    );
  }
  const date = parseStartDate(text);
  const ledgers =
    source ??
    rpcLedgerCloseTimes({
      rpcUrl: config.rpcUrls[0] ?? config.network.rpcUrl,
      ...(Object.keys(config.rpcHeaders).length > 0 ? { headers: config.rpcHeaders } : {}),
      retry: config.retry,
    });
  const found = await findStartLedger(ledgers, date);
  config.startLedger = found.ledger;
  log(
    `start date ${date.toISOString()} is ledger ${found.ledger} ` +
      `(closed ${new Date(found.closeTime * 1000).toISOString()}), found in ${found.lookups} lookups; ` +
      'streams with a saved cursor resume from it instead',
  );
}
