import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VISIBLE_COLUMNS,
  sanitiseVisibleColumns,
  toggleVisibleColumn,
} from '../../src/columnVisibility.js';

describe('columnVisibility (#468)', () => {
  it('falls back to every column for corrupt or empty stored values', () => {
    expect(sanitiseVisibleColumns(undefined)).toEqual([...DEFAULT_VISIBLE_COLUMNS]);
    expect(sanitiseVisibleColumns('ledger')).toEqual([...DEFAULT_VISIBLE_COLUMNS]);
    expect(sanitiseVisibleColumns([])).toEqual([...DEFAULT_VISIBLE_COLUMNS]);
    expect(sanitiseVisibleColumns(['bogus', 42])).toEqual([...DEFAULT_VISIBLE_COLUMNS]);
  });

  it('drops unknown and duplicate ids and keeps table order', () => {
    expect(sanitiseVisibleColumns(['tx', 'bogus', 'ledger', 'tx'])).toEqual(['ledger', 'tx']);
  });

  it('toggles a column and refuses to hide the last one', () => {
    expect(toggleVisibleColumn(['ledger', 'tx'], 'topic')).toEqual(['ledger', 'topic', 'tx']);
    expect(toggleVisibleColumn(['ledger', 'topic', 'tx'], 'topic')).toEqual(['ledger', 'tx']);
    expect(toggleVisibleColumn(['ledger'], 'ledger')).toEqual(['ledger']);
  });
});
