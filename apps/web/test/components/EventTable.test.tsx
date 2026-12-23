import { beforeEach, describe, expect, it } from 'vitest';
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { EventTable } from '../../src/components/EventTable.js';
import { LocaleProvider } from '../../src/i18n/index.js';
import { VIRTUALIZE_ABOVE } from '../../src/virtual.js';
import type { LensEvent } from '../../src/types.js';
import { makeEvents } from './fixtures.js';

/** EventTable with the expansion state App would own. */
function Harness({ events, showContract = false }: { events: LensEvent[]; showContract?: boolean }) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  return (
    <LocaleProvider>
      <EventTable
        events={events}
        network="testnet"
        expandedEventIds={expanded}
        onToggleExpanded={(id) =>
          setExpanded((current) => {
            const next = new Set(current);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
          })
        }
        showContract={showContract}
        onTopicClick={() => {}}
        loading={false}
        emptyMessage="empty"
        selectedIds={new Set()}
        onToggleSelect={() => {}}
        absolute={false}
      />
    </LocaleProvider>
  );
}

const rows = (container: HTMLElement) => [...container.querySelectorAll<HTMLTableRowElement>('tr.event-row')];

describe('row expansion', () => {
  it('the toggle button opens the detail drawer, and closes it again', () => {
    render(<Harness events={makeEvents(3)} />);
    const [toggle] = screen.getAllByRole('button', { name: 'Expand event details' });
    fireEvent.click(toggle!);
    expect(screen.getByRole('dialog', { name: 'Event details' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Collapse event details' }).getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Close event details' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Enter opens the drawer for a focused row and Escape closes it', () => {
    const { container } = render(<Harness events={makeEvents(3)} />);
    const [first] = rows(container);
    fireEvent.keyDown(first!, { key: 'Enter' });
    expect(first!.classList.contains('is-expanded')).toBe(true);
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(first!.classList.contains('is-expanded')).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the drawer open with the same event and tab while paging replaces events', () => {
    const events = makeEvents(3);
    const firstEvent = { ...events[0]!, valueXdr: 'FIRST_EVENT_VALUE_XDR' };
    const page = [firstEvent, ...events.slice(1)];
    const { container, rerender } = render(<Harness events={page} />);
    const [first] = rows(container);
    fireEvent.keyDown(first!, { key: 'Enter' });
    fireEvent.click(screen.getByRole('tab', { name: 'Raw XDR' }));
    expect(screen.getByRole('dialog').textContent).toContain('FIRST_EVENT_VALUE_XDR');

    rerender(<Harness events={events.slice(1)} />);
    expect(screen.getByRole('dialog').textContent).toContain('FIRST_EVENT_VALUE_XDR');
    expect(screen.getByRole('tab', { name: 'Raw XDR' }).getAttribute('aria-selected')).toBe('true');
  });

  it('arrow keys move focus between rows (#69)', () => {
    const { container } = render(<Harness events={makeEvents(3)} />);
    const [first, second] = rows(container);
    first!.focus();
    fireEvent.keyDown(first!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(first);
  });
});

describe('virtualisation (#64)', () => {
  it('renders every row below the threshold', () => {
    const { container } = render(<Harness events={makeEvents(VIRTUALIZE_ABOVE)} />);
    expect(rows(container)).toHaveLength(VIRTUALIZE_ABOVE);
    expect(container.querySelector('tr.virtual-spacer')).toBeNull();
  });

  it('10 000 loaded rows render only a window of them, with a spacer for the rest', () => {
    const started = performance.now();
    const { container } = render(<Harness events={makeEvents(10_000)} />);
    const elapsed = performance.now() - started;
    const rendered = rows(container).length;

    expect(rendered).toBeGreaterThan(10);
    expect(rendered).toBeLessThan(100);
    const spacer = container.querySelector<HTMLTableCellElement>('tr.virtual-spacer td');
    expect(Number.parseFloat(spacer!.style.height)).toBeGreaterThan(300_000);
    expect(container.querySelector('table')!.getAttribute('aria-rowcount')).toBe('10001');
    // Recorded in the PR; logged so a CI run shows the number too.
    console.info(`[#64] 10 000 rows: ${rendered} rendered, first render ${elapsed.toFixed(0)}ms (jsdom)`);
  });

  it('ArrowDown past the last rendered row brings the next one in and focuses it', () => {
    const { container } = render(<Harness events={makeEvents(10_000)} />);
    let current = rows(container)[0]!;
    current.focus();
    const steps = rows(container).length + 5; // well past the initial window
    for (let i = 0; i < steps; i++) {
      fireEvent.keyDown(current, { key: 'ArrowDown' });
      current = document.activeElement as HTMLTableRowElement;
    }
    expect(current.classList.contains('event-row')).toBe(true);
    expect(current.getAttribute('aria-rowindex')).toBe(String(steps + 2));
  });

  it('opening a row in the drawer still works when the table is windowed', () => {
    const { container } = render(<Harness events={makeEvents(10_000)} />);
    const [first] = rows(container);
    fireEvent.keyDown(first!, { key: 'Enter' });
    expect(screen.getByRole('dialog', { name: 'Event details' })).toBeTruthy();
  });
});

describe('pinned columns (#467)', () => {
  beforeEach(() => window.localStorage.clear());

  const pinButton = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

  it('pins a column in header and body, after the select/expand columns', () => {
    const { container } = render(<Harness events={makeEvents(3)} />);
    fireEvent.click(pinButton('Pin Ledger column'));

    expect(pinButton('Unpin Ledger column').getAttribute('aria-pressed')).toBe('true');
    const header = container.querySelector('th.col-ledger') as HTMLElement;
    expect(header.classList.contains('is-pinned')).toBe(true);
    expect(header.style.left).toBe('56px'); // select (30) + expand (26)
    const cells = [...container.querySelectorAll<HTMLElement>('td.col-ledger')];
    expect(cells).toHaveLength(3);
    for (const cell of cells) {
      expect(cell.classList.contains('is-pinned')).toBe(true);
      expect(cell.style.left).toBe('56px');
    }
    // The leading columns stay put too, so the pinned column does not cover them.
    expect((container.querySelector('td.col-select') as HTMLElement).style.left).toBe('0px');
    expect((container.querySelector('td.col-toggle') as HTMLElement).style.left).toBe('30px');
    expect(window.localStorage.getItem('lens.pinnedColumns')).toBe('["ledger"]');
  });

  it('allows a second pin at the next offset, refuses a third, and unpinning frees a slot', () => {
    const { container } = render(<Harness events={makeEvents(2)} />);
    fireEvent.click(pinButton('Pin Ledger column'));
    fireEvent.click(pinButton('Pin Topic column'));

    const topic = container.querySelector('th.col-topic') as HTMLElement;
    expect(topic.classList.contains('is-pinned')).toBe(true);
    expect(topic.style.left).toBe('186px'); // 56 + ledger width (130)
    expect(topic.classList.contains('is-pinned-last')).toBe(true);

    const third = pinButton('Pin Value column');
    expect(third.disabled).toBe(true);
    expect(third.title).toContain('At most two columns');
    fireEvent.click(third);
    expect(container.querySelector('th.col-value')!.classList.contains('is-pinned')).toBe(false);

    fireEvent.click(pinButton('Unpin Ledger column'));
    expect(container.querySelector('th.col-ledger')!.classList.contains('is-pinned')).toBe(false);
    expect(pinButton('Pin Value column').disabled).toBe(false);
    fireEvent.click(pinButton('Pin Value column'));
    expect(pinButton('Unpin Value column').getAttribute('aria-pressed')).toBe('true');
    expect(window.localStorage.getItem('lens.pinnedColumns')).toBe('["topic","value"]');
  });

  it('restores the saved preference on remount', () => {
    window.localStorage.setItem('lens.pinnedColumns', '["ledger","tx"]');
    const { container } = render(<Harness events={makeEvents(2)} />);
    expect(pinButton('Unpin Ledger column').getAttribute('aria-pressed')).toBe('true');
    expect(pinButton('Unpin Tx column').getAttribute('aria-pressed')).toBe('true');
    expect((container.querySelector('th.col-tx') as HTMLElement).style.left).toBe('186px');
  });

  it('a corrupt saved preference falls back to no pins', () => {
    window.localStorage.setItem('lens.pinnedColumns', '"ledger"');
    const { container } = render(<Harness events={makeEvents(2)} />);
    expect(container.querySelectorAll('.is-pinned')).toHaveLength(0);
    expect(pinButton('Pin Ledger column').disabled).toBe(false);
  });

  it('unknown, duplicated and extra saved columns are dropped, capped at two', () => {
    window.localStorage.setItem('lens.pinnedColumns', '["bogus","ledger","ledger","tx","value"]');
    render(<Harness events={makeEvents(2)} />);
    expect(pinButton('Unpin Ledger column').getAttribute('aria-pressed')).toBe('true');
    expect(pinButton('Unpin Tx column').getAttribute('aria-pressed')).toBe('true');
    expect(pinButton('Pin Value column').disabled).toBe(true);
  });

  it('pinned cells stay pinned on the rows a virtualised table renders', () => {
    window.localStorage.setItem('lens.pinnedColumns', '["ledger"]');
    const { container } = render(<Harness events={makeEvents(10_000)} />);
    const rendered = rows(container).length;
    expect(rendered).toBeLessThan(100);
    const pinnedCells = container.querySelectorAll('td.col-ledger.is-pinned');
    expect(pinnedCells).toHaveLength(rendered);
    expect((pinnedCells[0] as HTMLElement).style.left).toBe('56px');
  });
});

describe('visible columns (#468)', () => {
  beforeEach(() => window.localStorage.clear());

  const openPicker = () => fireEvent.click(screen.getByRole('button', { name: 'Columns' }));
  const checkbox = (column: string) =>
    screen.getByRole('checkbox', { name: `Show ${column} column` }) as HTMLInputElement;

  it('hides a column from the header and every row and remembers the choice', () => {
    const { container } = render(<Harness events={makeEvents(3)} showContract />);
    expect(container.querySelector('th.col-topic')).not.toBeNull();
    expect(container.querySelectorAll('td.col-topic')).toHaveLength(3);

    openPicker();
    fireEvent.click(checkbox('Topic'));

    expect(container.querySelector('th.col-topic')).toBeNull();
    expect(container.querySelectorAll('td.col-topic')).toHaveLength(0);
    expect(checkbox('Topic').checked).toBe(false);
    // Other columns are untouched.
    expect(container.querySelector('th.col-ledger')).not.toBeNull();
    expect(container.querySelectorAll('td.col-tx')).toHaveLength(3);
    expect(window.localStorage.getItem('lens.visibleColumns')).toBe(
      '["ledger","contract","value","tx"]',
    );
  });

  it('restores the saved preference on remount', () => {
    window.localStorage.setItem('lens.visibleColumns', '["ledger","tx"]');
    const { container } = render(<Harness events={makeEvents(2)} showContract />);

    expect(container.querySelector('th.col-ledger')).not.toBeNull();
    expect(container.querySelector('th.col-tx')).not.toBeNull();
    expect(container.querySelector('th.col-contract')).toBeNull();
    expect(container.querySelector('th.col-topic')).toBeNull();
    expect(container.querySelector('th.col-value')).toBeNull();

    openPicker();
    expect(checkbox('Ledger').checked).toBe(true);
    expect(checkbox('Tx').checked).toBe(true);
    expect(checkbox('Topic').checked).toBe(false);
    expect(checkbox('Contract').checked).toBe(false);
  });

  it('falls back to every column when the saved value is corrupt or empty', () => {
    for (const stored of ['"ledger"', '{"ledger":true}', '[]', '["bogus"]']) {
      window.localStorage.setItem('lens.visibleColumns', stored);
      const { container, unmount } = render(<Harness events={makeEvents(2)} />);
      expect(container.querySelector('th.col-ledger')).not.toBeNull();
      expect(container.querySelector('th.col-topic')).not.toBeNull();
      expect(container.querySelector('th.col-value')).not.toBeNull();
      expect(container.querySelector('th.col-tx')).not.toBeNull();
      unmount();
    }
  });

  it('cannot hide the last visible column', () => {
    window.localStorage.setItem('lens.visibleColumns', '["ledger"]');
    const { container } = render(<Harness events={makeEvents(2)} />);

    expect(container.querySelector('th.col-ledger')).not.toBeNull();
    openPicker();
    const ledger = checkbox('Ledger');
    expect(ledger.checked).toBe(true);
    expect(ledger.disabled).toBe(true);
    expect(ledger.title).toContain('At least one column');
  });

  it('shrinking the table keeps detail rows spanning the remaining columns', () => {
    window.localStorage.setItem('lens.visibleColumns', '["ledger","topic"]');
    const { container } = render(<Harness events={makeEvents(2)} showContract />);
    fireEvent.keyDown(rows(container)[0]!, { key: 'Enter' });
    const detailCell = container.querySelector<HTMLTableCellElement>('tr.detail-row td');
    expect(detailCell!.colSpan).toBe(4); // select + expand + ledger + topic
  });
});
