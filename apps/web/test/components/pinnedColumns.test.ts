import { describe, expect, it } from 'vitest';
import {
  pinnedOffsets,
  sanitisePinnedColumns,
  togglePinnedColumn,
} from '../../src/pinnedColumns.js';

describe('pinnedColumns (#467)', () => {
  it('sanitises stored values', () => {
    expect(sanitisePinnedColumns(undefined)).toEqual([]);
    expect(sanitisePinnedColumns('ledger')).toEqual([]);
    expect(sanitisePinnedColumns([42, null])).toEqual([]);
    expect(sanitisePinnedColumns(['tx', 'ledger', 'tx', 'value'])).toEqual(['tx', 'ledger']);
  });

  it('toggles, refusing a third pin', () => {
    expect(togglePinnedColumn([], 'ledger')).toEqual(['ledger']);
    expect(togglePinnedColumn(['ledger'], 'ledger')).toEqual([]);
    expect(togglePinnedColumn(['ledger', 'tx'], 'value')).toEqual(['ledger', 'tx']);
  });

  it('offsets follow table order, not pin order', () => {
    // Pinned tx first, ledger second: ledger still sticks first.
    expect(pinnedOffsets(['tx', 'ledger'], true)).toEqual({ ledger: 56, tx: 186 });
    expect(pinnedOffsets(['contract', 'ledger'], true)).toEqual({ ledger: 56, contract: 186 });
  });

  it('a pinned contract column takes no space while it is not shown', () => {
    expect(pinnedOffsets(['contract', 'topic'], false)).toEqual({ topic: 56 });
    expect(pinnedOffsets(['contract', 'topic'], true)).toEqual({ contract: 56, topic: 216 });
  });
});
