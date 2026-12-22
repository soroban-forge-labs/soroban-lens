import type { RawEvent } from './types.js';

/**
 * A place in a `getEvents` page where the ledgers went backwards (#354).
 *
 * The RPC returns events in ledger order, and a later ledger never closes
 * before an earlier one. Close times are stored as-is and drive every
 * time-based query, so a node that breaks either rule would corrupt those
 * queries without anyone noticing.
 */
export interface OrderViolation {
  /** `ledger`: the sequence decreased. `close_time`: the sequence did not, but the close time did. */
  kind: 'ledger' | 'close_time';
  /** Position in the page of the event that went backwards. */
  index: number;
  previous: Pick<RawEvent, 'id' | 'ledger' | 'ledgerClosedAt'>;
  event: Pick<RawEvent, 'id' | 'ledger' | 'ledgerClosedAt'>;
}

/**
 * Every place in a page where the ledger sequence or close time decreases,
 * comparing each event with the one before it. An unparseable close time is
 * skipped rather than reported: it is not evidence of reordering.
 */
export function findOrderViolations(events: readonly RawEvent[]): OrderViolation[] {
  const violations: OrderViolation[] = [];
  for (let i = 1; i < events.length; i++) {
    const previous = events[i - 1]!;
    const event = events[i]!;
    let kind: OrderViolation['kind'] | undefined;
    if (event.ledger < previous.ledger) {
      kind = 'ledger';
    } else {
      const before = Date.parse(previous.ledgerClosedAt);
      const after = Date.parse(event.ledgerClosedAt);
      if (Number.isFinite(before) && Number.isFinite(after) && after < before) kind = 'close_time';
    }
    if (kind) violations.push({ kind, index: i, previous: pick(previous), event: pick(event) });
  }
  return violations;
}

/** One line for the log: how many, and the first offender. */
export function describeOrderViolations(violations: readonly OrderViolation[], source: string): string {
  const first = violations[0]!;
  const what = first.kind === 'ledger'
    ? `ledger ${first.event.ledger} follows ledger ${first.previous.ledger}`
    : `ledger ${first.event.ledger} closed at ${first.event.ledgerClosedAt}, before ledger ` +
      `${first.previous.ledger} at ${first.previous.ledgerClosedAt}`;
  return (
    `getEvents page from ${source} goes backwards ${violations.length} time(s); first at event ` +
    `${first.event.id}: ${what}. Close times from this node may be wrong.`
  );
}

function pick(e: RawEvent): OrderViolation['event'] {
  return { id: e.id, ledger: e.ledger, ledgerClosedAt: e.ledgerClosedAt };
}

/** Host and port of an RPC URL, for messages: never its path or query, which can hold API keys. */
export function rpcHost(rpcUrl: string): string {
  try {
    return new URL(rpcUrl).host || 'the RPC node';
  } catch {
    return 'the RPC node';
  }
}
