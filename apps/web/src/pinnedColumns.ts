/**
 * Pinned columns in the events table (#467).
 *
 * On narrow screens the ledger and contract columns scroll out of view, so a
 * user may pin up to two data columns to the left. Pinning is purely visual:
 * the DOM column order never changes, pinned cells get `position: sticky`
 * with a `left` offset, and row windowing (#64) is untouched because which
 * rows render has nothing to do with where a cell sticks horizontally.
 *
 * The select and expand columns always stay put once anything is pinned, so
 * the first pinned column sticks after them rather than covering them.
 */

/** Data columns that can be pinned, in table order. */
export const PINNABLE_COLUMNS = ['ledger', 'contract', 'topic', 'value', 'tx'] as const;

export type PinnableColumn = (typeof PINNABLE_COLUMNS)[number];

/** At most two pinned columns: more would leave no room to scroll under them. */
export const MAX_PINNED_COLUMNS = 2;

/**
 * Column widths in px, mirroring styles.css. Sticky offsets are arithmetic on
 * these, so the two must agree; the widths are fixed in CSS for exactly this
 * reason (topic and value included, even though they could flex).
 */
export const COLUMN_WIDTHS: Record<PinnableColumn, number> = {
  ledger: 130,
  contract: 160,
  topic: 190,
  value: 340,
  tx: 130,
};

/** Width of the always-present select + expand columns before the data. */
export const LEADING_COLUMNS_WIDTH = 30 + 26;

function isPinnableColumn(value: unknown): value is PinnableColumn {
  return typeof value === 'string' && (PINNABLE_COLUMNS as readonly string[]).includes(value);
}

/**
 * Make a stored preference safe to use: anything that is not an array of
 * known column ids (an older build, a hand-edited value, corruption) becomes
 * no pins, duplicates collapse, and the list is capped at the maximum.
 */
export function sanitisePinnedColumns(value: unknown): PinnableColumn[] {
  if (!Array.isArray(value)) return [];
  const pinned: PinnableColumn[] = [];
  for (const entry of value) {
    if (isPinnableColumn(entry) && !pinned.includes(entry)) pinned.push(entry);
    if (pinned.length === MAX_PINNED_COLUMNS) break;
  }
  return pinned;
}

/**
 * Pin or unpin one column. Pinning a third column is refused (the caller
 * disables the button and explains why) rather than silently unpinning one
 * the user chose earlier.
 */
export function togglePinnedColumn(
  pinned: readonly PinnableColumn[],
  column: PinnableColumn,
): PinnableColumn[] {
  if (pinned.includes(column)) return pinned.filter((c) => c !== column);
  if (pinned.length >= MAX_PINNED_COLUMNS) return [...pinned];
  return [...pinned, column];
}

/**
 * The sticky `left` offset for each pinned column that is currently shown.
 *
 * Offsets follow table order, not pin order, so the pinned block reads the
 * same way the columns do. A pinned column that is not shown (contract when
 * a single contract is filtered) keeps its preference but takes no space.
 */
export function pinnedOffsets(
  pinned: readonly PinnableColumn[],
  showContract: boolean,
): Partial<Record<PinnableColumn, number>> {
  const offsets: Partial<Record<PinnableColumn, number>> = {};
  let left = LEADING_COLUMNS_WIDTH;
  for (const column of PINNABLE_COLUMNS) {
    if (!pinned.includes(column)) continue;
    if (column === 'contract' && !showContract) continue;
    offsets[column] = left;
    left += COLUMN_WIDTHS[column];
  }
  return offsets;
}
