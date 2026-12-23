import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { EventTable } from '../../src/components/EventTable.js';
import { CopyButton } from '../../src/components/CopyButton.js';
import { LocaleProvider } from '../../src/i18n/index.js';
import { eventJson } from '../../src/format.js';
import type { LensEvent } from '../../src/types.js';
import { makeEvent, makeEvents } from './fixtures.js';

function Table({ events, onToggleExpanded = () => {} }: { events: LensEvent[]; onToggleExpanded?: (id: string) => void }) {
  return (
    <LocaleProvider>
      <EventTable
        events={events}
        network="testnet"
        expandedEventIds={new Set()}
        onToggleExpanded={onToggleExpanded}
        showContract={false}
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

let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard');
});

describe('Copy JSON row action (#241)', () => {
  it('copies the full API representation of the row\'s event', async () => {
    const event = makeEvent(7, {
      decodeError: 'unknown spec',
      typed: { name: 'transfer', source: 'wasm', wasmHash: 'ab'.repeat(32), fields: [] },
    });
    const { container } = render(<Table events={[makeEvent(1), event]} />);
    const row = container.querySelector<HTMLElement>(`tr[data-event-id="${event.id}"]`)!;

    const button = within(row).getByRole('button', { name: 'Copy event as JSON' });
    expect(button.textContent).toBe('Copy JSON');
    await act(async () => {
      fireEvent.click(button);
    });

    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0]![0] as string;
    expect(copied).toBe(eventJson(event));
    expect(JSON.parse(copied)).toEqual(event);
    expect(within(row).getAllByRole('status').some((s) => s.textContent === 'Copied')).toBe(true);
  });

  it('does not expand the row when clicked', async () => {
    const onToggleExpanded = vi.fn();
    render(<Table events={makeEvents(1)} onToggleExpanded={onToggleExpanded} />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy event as JSON' }));
    });
    expect(onToggleExpanded).not.toHaveBeenCalled();
  });

  it('reports a failure when the clipboard rejects', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'));
    render(<Table events={makeEvents(1)} />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy event as JSON' }));
    });
    expect(screen.getAllByRole('status').some((s) => s.textContent === 'Copy failed')).toBe(true);
  });
});

describe('CopyButton', () => {
  it('evaluates a function value only on click and keeps the default text', async () => {
    const value = vi.fn(() => 'lazy');
    render(<CopyButton value={value} label="thing" />);
    expect(value).not.toHaveBeenCalled();
    const button = screen.getByRole('button', { name: 'Copy thing' });
    expect(button.textContent).toBe('Copy');
    await act(async () => {
      fireEvent.click(button);
    });
    expect(value).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith('lazy');
  });
});
