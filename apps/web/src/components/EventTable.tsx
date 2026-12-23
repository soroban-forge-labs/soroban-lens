import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { LensEvent } from '../types.js';
import { EventRow } from './EventRow.js';
import { EventDetailDrawer } from './EventDetailDrawer.js';
import { useLocale } from '../i18n/index.js';
import {
  computeWindow,
  ESTIMATED_ROW_PX,
  scrollToReveal,
  VIRTUALIZE_ABOVE,
} from '../virtual.js';
import { usePersistentState } from '../hooks.js';
import {
  MAX_PINNED_COLUMNS,
  PINNABLE_COLUMNS,
  pinnedOffsets,
  sanitisePinnedColumns,
  togglePinnedColumn,
  type PinnableColumn,
} from '../pinnedColumns.js';
import {
  DEFAULT_VISIBLE_COLUMNS,
  sanitiseVisibleColumns,
  toggleVisibleColumn,
  VISIBLE_COLUMNS_KEY,
  type ColumnId,
} from '../columnVisibility.js';

// Props for the EventTable component
interface Props {
  events: LensEvent[];
  network: string;
  expandedEventIds: Set<string>;
  onToggleExpanded: (eventId: string) => void;
  showContract: boolean;
  onTopicClick: (topic: string) => void;
  loading: boolean;
  emptyMessage: string;
  selectedIds: ReadonlySet<string>;
  onToggleSelect: (id: string) => void;
  /** Whether the Ledger column shows absolute time instead of relative. */
  absolute: boolean;
  /** Set the address/contract filter when an address in a decoded field is clicked (#79). */
  onAddressClick?: (address: string) => void;
  /** Open the transaction events panel for a given hash (#65). */
  onTxHashClick?: (txHash: string) => void;
  /** Lookup from contractId to its human-readable label (Module 3). */
  contractLabels?: Record<string, string>;
}

interface Viewport {
  /** Viewport top relative to the top of the table body; negative while the table is below the fold. */
  scrollTop: number;
  height: number;
}

/**
 * The event table. Above `VIRTUALIZE_ABOVE` rows only the rows near the
 * viewport are rendered (#64), between two spacer rows; below it every row is,
 * exactly as before.
 *
 * The page itself scrolls, not an inner box, so the header, filters and
 * "Load more" button keep their place in the document flow and nothing about
 * the layout changes when windowing switches on.
 */
export function EventTable({
  events, network, expandedEventIds, onToggleExpanded, showContract, onTopicClick, loading, emptyMessage, selectedIds, onToggleSelect, absolute, onAddressClick, onTxHashClick,
  contractLabels,
}: Props): React.JSX.Element {
  const { t } = useLocale();
  const virtualized = events.length > VIRTUALIZE_ABOVE;
  const bodyRef = useRef<HTMLTableSectionElement>(null);
  const eventCache = useRef(new Map<string, LensEvent>());
  // Measured height of each event's row plus its detail row, by id, so a
  // measurement survives the row scrolling out and back in.
  const measured = useRef(new Map<string, number>());
  const [measureVersion, setMeasureVersion] = useState(0);
  const [viewport, setViewport] = useState<Viewport>(() => ({
    scrollTop: 0,
    height: typeof window === 'undefined' ? 800 : window.innerHeight,
  }));
  const pendingFocus = useRef<string | null>(null);
  // Pinned columns (#467): up to two data columns stick to the left while the
  // rest scroll under them. The stored value is sanitised on every read, so a
  // corrupt or outdated preference falls back to no pins instead of breaking
  // the table; the choice itself is saved per browser.
  const [storedPinned, setStoredPinned] = usePersistentState<unknown>('lens.pinnedColumns', []);
  const pinned = sanitisePinnedColumns(storedPinned);
  // Hidden columns (#468): the picker saves which data columns are shown, per
  // browser. A corrupt preference or one that would leave no column visible
  // falls back to the defaults instead of breaking the table.
  const [storedVisible, setStoredVisible] = usePersistentState<unknown>(
    VISIBLE_COLUMNS_KEY,
    [...DEFAULT_VISIBLE_COLUMNS],
  );
  const visible = sanitiseVisibleColumns(storedVisible);
  const applicable = useMemo(
    () => (showContract ? [...PINNABLE_COLUMNS] : PINNABLE_COLUMNS.filter((c) => c !== 'contract')),
    [showContract],
  );
  const shown = applicable.filter((column) => visible.includes(column));
  const displayed = shown.length > 0 ? shown : applicable;
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerPanelId = useId();
  const toggleVisible = useCallback(
    (column: ColumnId): void => {
      if (displayed.length <= 1 && displayed.includes(column)) return;
      const base = shown.length > 0
        ? visible
        : sanitiseVisibleColumns([...visible, ...applicable]);
      setStoredVisible(toggleVisibleColumn(base, column));
    },
    [displayed, shown.length, visible, applicable, setStoredVisible],
  );
  const offsets = pinnedOffsets(
    pinned.filter((column) => displayed.includes(column)),
    showContract,
  );
  const lastPinned = [...PINNABLE_COLUMNS].reverse().find((c) => offsets[c] !== undefined);
  const togglePinned = useCallback(
    (column: PinnableColumn): void => {
      setStoredPinned(togglePinnedColumn(sanitisePinnedColumns(storedPinned), column));
    },
    [storedPinned, setStoredPinned],
  );

  const heights = useMemo(
    () => events.map((e) => measured.current.get(e.id) ?? ESTIMATED_ROW_PX),
    // measureVersion is what tells this memo a measurement landed.
    [events, measureVersion],
  );

  const readViewport = useCallback((): Viewport | null => {
    const body = bodyRef.current;
    if (!body) return null;
    return { scrollTop: -body.getBoundingClientRect().top, height: window.innerHeight };
  }, []);

  // One read per animation frame however fast scroll events arrive.
  useEffect(() => {
    if (!virtualized) return;
    let frame = 0;
    const update = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const next = readViewport();
        if (next) setViewport((current) => (sameViewport(current, next) ? current : next));
      });
    };
    update();
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [virtualized, readViewport]);

  const range = virtualized
    ? computeWindow({ heights, scrollTop: viewport.scrollTop, viewportHeight: viewport.height })
    : { start: 0, end: events.length, padTop: 0, padBottom: 0 };

  // Measure what rendered. A 0 height means no layout (jsdom, a hidden tab)
  // and is ignored, so estimates stand rather than collapsing every row.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || !virtualized) return;
    const sums = new Map<string, number>();
    for (const row of body.querySelectorAll<HTMLTableRowElement>('tr[data-event-id], tr[data-detail-for]')) {
      const id = row.dataset.eventId ?? row.dataset.detailFor;
      const h = row.getBoundingClientRect().height;
      if (id && h > 0) sums.set(id, (sums.get(id) ?? 0) + h);
    }
    let changed = false;
    for (const [id, h] of sums) {
      if (Math.abs((measured.current.get(id) ?? 0) - h) > 0.5) {
        measured.current.set(id, h);
        changed = true;
      }
    }
    if (changed) setMeasureVersion((v) => v + 1);
  });

  // Rows that are no longer loaded (a new filter) have no use for a height.
  useEffect(() => {
    const loaded = new Set(events.map((e) => e.id));
    for (const id of measured.current.keys()) if (!loaded.has(id)) measured.current.delete(id);
  }, [events]);
  // Expanding or collapsing changes a row's height; forget the old one so the
  // estimate applies until it is measured again in its new state.
  const toggleExpanded = useCallback(
    (id: string): void => {
      measured.current.delete(id);
      onToggleExpanded(id);
    },
    [onToggleExpanded],
  );

  // Arrow-key navigation (#69). The target row may be outside the rendered
  // window, so scroll it in first and focus it once it has rendered.
  const navigate = useCallback(
    (fromId: string, delta: 1 | -1): void => {
      const index = events.findIndex((e) => e.id === fromId) + delta;
      const target = events[index];
      if (!target) return;
      const row = bodyRef.current?.querySelector<HTMLTableRowElement>(`tr[data-event-id="${CSS.escape(target.id)}"]`);
      if (row && !virtualized) {
        row.focus();
        return;
      }
      const current = readViewport() ?? viewport;
      const to = scrollToReveal(heights, index, current.scrollTop, current.height);
      if (to !== null) window.scrollBy({ top: to - current.scrollTop });
      // From the arithmetic rather than a fresh DOM read: the window has to
      // include the target on the very next render, before the browser's
      // scroll event comes round.
      setViewport({ scrollTop: to ?? current.scrollTop, height: current.height });
      pendingFocus.current = target.id;
      if (row) {
        row.focus();
        pendingFocus.current = null;
      } else {
        setMeasureVersion((v) => v + 1); // re-render with the target in range
      }
    },
    [events, heights, virtualized, readViewport, viewport],
  );

  useLayoutEffect(() => {
    const id = pendingFocus.current;
    if (!id) return;
    const row = bodyRef.current?.querySelector<HTMLTableRowElement>(`tr[data-event-id="${CSS.escape(id)}"]`);
    if (row) {
      row.focus();
      pendingFocus.current = null;
    }
  });

  if (events.length === 0) {
    return (
      <div className="empty">
        {loading ? t('loading') : emptyMessage}
      </div>
    );
  }

  // The drawer keeps its event open while paging even if the row is no longer
  // part of the loaded page, by falling back to the last copy seen in the table.
  const activeId = expandedEventIds.size > 0 ? [...expandedEventIds].at(-1) : undefined;
  for (const event of events) eventCache.current.set(event.id, event);
  const activeEvent = activeId
    ? events.find((event) => event.id === activeId) ?? eventCache.current.get(activeId)
    : undefined;

  const columns = displayed.length + 2;
  const anyPinned = lastPinned !== undefined;
  const columnLabel = (column: ColumnId): string =>
    t(
      column === 'ledger' ? 'colLedger'
        : column === 'contract' ? 'colContract'
          : column === 'topic' ? 'colTopic'
            : column === 'value' ? 'colValue'
              : 'colTx',
    );
  const header = (column: PinnableColumn, label: string): React.JSX.Element => {
    const isPinned = pinned.includes(column);
    const atLimit = !isPinned && pinned.length >= MAX_PINNED_COLUMNS;
    const left = offsets[column];
    return (
      <th
        className={`col-${column}${left !== undefined ? ' is-pinned' : ''}${column === lastPinned ? ' is-pinned-last' : ''}`}
        {...(left !== undefined ? { style: { left } } : {})}
      >
        <span className="col-header">
          {label}
          <button
            type="button"
            className="pin-button"
            aria-pressed={isPinned}
            aria-label={t(isPinned ? 'unpinColumn' : 'pinColumn', { column: label })}
            title={atLimit ? t('pinColumnLimit') : t(isPinned ? 'unpinColumn' : 'pinColumn', { column: label })}
            disabled={atLimit}
            onClick={() => togglePinned(column)}
          >
            {isPinned ? '📌' : '📍'}
          </button>
        </span>
      </th>
    );
  };
  return (
    <>
    <div className="column-picker">
      <button
        type="button"
        className="column-picker-toggle"
        aria-expanded={pickerOpen}
        aria-controls={pickerPanelId}
        title={t('chooseColumns')}
        onClick={() => setPickerOpen((open) => !open)}
      >
        {t('columns')}
      </button>
      {pickerOpen && (
        <div id={pickerPanelId} className="column-picker-panel" role="group" aria-label={t('chooseColumns')}>
          {applicable.map((column) => {
            const label = columnLabel(column);
            const checked = displayed.includes(column);
            const lastVisible = checked && displayed.length <= 1;
            return (
              <label key={column} className="column-picker-option">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={lastVisible}
                  aria-label={t('showColumn', { column: label })}
                  title={lastVisible ? t('lastColumnRequired') : undefined}
                  onChange={() => toggleVisible(column)}
                />
                {label}
              </label>
            );
          })}
        </div>
      )}
    </div>
    <div className="event-table-scroll">
    <table className="event-table" {...(virtualized ? { 'aria-rowcount': events.length + 1 } : {})}>
      <thead>
        <tr>
          <th className={`col-select${anyPinned ? ' is-pinned' : ''}`} {...(anyPinned ? { style: { left: 0 } } : {})}><span className="sr-only">Compare</span></th>
          <th className={`col-toggle${anyPinned ? ' is-pinned' : ''}`} {...(anyPinned ? { style: { left: 30 } } : {})}><span className="sr-only">{t('colExpand')}</span></th>
          {displayed.map((column) => header(column, columnLabel(column)))}
        </tr>
      </thead>
      <tbody ref={bodyRef}>
        {range.padTop > 0 && <Spacer height={range.padTop} columns={columns} />}
        {events.slice(range.start, range.end).map((event, i) => (
          <EventRow
            key={event.id}
            event={event}
            network={network}
            expanded={expandedEventIds.has(event.id)}
            onToggleExpanded={toggleExpanded}
            showContract={showContract}
            visibleColumns={displayed}
            onTopicClick={onTopicClick}
            selected={selectedIds.has(event.id)}
            onToggleSelect={onToggleSelect}
            absolute={absolute}
            onNavigate={navigate}
            onTxHashClick={onTxHashClick}
            contractLabel={contractLabels?.[event.contractId]}
            pinnedOffsets={offsets}
            lastPinnedColumn={lastPinned}
            // +2: aria-rowindex is 1-based and the header row is row 1.
            rowIndex={virtualized ? range.start + i + 2 : undefined}
          />
        ))}
        {range.padBottom > 0 && <Spacer height={range.padBottom} columns={columns} />}
      </tbody>
    </table>
    </div>
    {activeEvent && activeId && (
      <EventDetailDrawer
        event={activeEvent}
        network={network}
        onClose={() => onToggleExpanded(activeId)}
        onAddressClick={onAddressClick}
      />
    )}
    </>
  );
}

/** Stands in for rows that are not rendered, so the scrollbar and page height stay true. */
function Spacer({ height, columns }: { height: number; columns: number }): React.JSX.Element {
  return (
    <tr className="virtual-spacer" aria-hidden="true">
      <td colSpan={columns} style={{ height, padding: 0, border: 0 }} />
    </tr>
  );
}

function sameViewport(a: Viewport, b: Viewport): boolean {
  return Math.abs(a.scrollTop - b.scrollTop) < 1 && a.height === b.height;
}
