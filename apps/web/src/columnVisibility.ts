/**
 * Visible columns in the events table (#468).
 *
 * The table always shows the select and expand controls; the data columns
 * (ledger, contract, topic, value, tx) can be picked by the user. The choice
 * is persisted per browser in localStorage, and a corrupt or outdated value
 * falls back to showing every column rather than an empty table.
 */
import { PINNABLE_COLUMNS, type PinnableColumn } from './pinnedColumns.js';

export const VISIBLE_COLUMNS_KEY = 'lens.visibleColumns';

export type ColumnId = PinnableColumn;

/** Every data column, in table order, is shown until the user hides one. */
export const DEFAULT_VISIBLE_COLUMNS: readonly ColumnId[] = PINNABLE_COLUMNS;

function isColumnId(value: unknown): value is ColumnId {
  return typeof value === 'string' && (PINNABLE_COLUMNS as readonly string[]).includes(value);
}

/**
 * Make a stored preference safe to use. Anything that is not a non-empty array
 * of known column ids (an older build, a hand-edited value, corruption) falls
 * back to every column; unknown ids and duplicates are dropped and the result
 * is returned in table order.
 */
export function sanitiseVisibleColumns(value: unknown): ColumnId[] {
  const all = [...PINNABLE_COLUMNS];
  if (!Array.isArray(value)) return all;
  const chosen = new Set(value.filter(isColumnId));
  if (chosen.size === 0) return all;
  return all.filter((column) => chosen.has(column));
}

/**
 * Show or hide one column. Hiding the last visible column is refused so the
 * table cannot end up with no data columns at all.
 */
export function toggleVisibleColumn(
  visible: readonly ColumnId[],
  column: ColumnId,
): ColumnId[] {
  if (visible.includes(column)) {
    if (visible.length <= 1) return [...visible];
    return visible.filter((c) => c !== column);
  }
  const next = new Set<ColumnId>([...visible, column]);
  return PINNABLE_COLUMNS.filter((c) => next.has(c));
}
