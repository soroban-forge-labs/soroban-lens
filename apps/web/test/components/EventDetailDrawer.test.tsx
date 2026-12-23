import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { EventDetailDrawer } from '../../src/components/EventDetailDrawer.js';
import { LocaleProvider } from '../../src/i18n/index.js';
import { makeEvent } from './fixtures.js';

const event = makeEvent(3, {
  topicsXdr: ['TOPIC_XDR_A', 'TOPIC_XDR_B'],
  valueXdr: 'VALUE_XDR_B64',
  transactionIndex: 2,
  operationIndex: 1,
});

function DrawerHarness({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <LocaleProvider>
      <button type="button" onClick={() => setOpen(true)}>open event</button>
      {open && (
        <EventDetailDrawer
          event={event}
          network="testnet"
          onClose={() => {
            setOpen(false);
            onClose?.();
          }}
        />
      )}
    </LocaleProvider>
  );
}

describe('EventDetailDrawer (#240)', () => {
  it('shows decoded JSON, raw XDR and transaction context in tabs', () => {
    render(
      <LocaleProvider>
        <EventDetailDrawer event={event} network="testnet" onClose={() => {}} />
      </LocaleProvider>,
    );

    expect(screen.getByRole('dialog', { name: 'Event details' })).toBeTruthy();
    expect(screen.getAllByRole('tab')).toHaveLength(3);
    const decodedTab = screen.getByRole('tab', { name: 'Decoded JSON' });
    expect(decodedTab.getAttribute('aria-selected')).toBe('true');
    const decoded = screen.getByRole('tabpanel', { name: 'Decoded JSON' });
    expect(decoded.textContent).toContain('1003');
    expect(decoded.textContent).not.toContain('VALUE_XDR_B64');

    fireEvent.click(screen.getByRole('tab', { name: 'Raw XDR' }));
    expect(screen.getByRole('tab', { name: 'Raw XDR' }).getAttribute('aria-selected')).toBe('true');
    const raw = screen.getByRole('tabpanel', { name: 'Raw XDR' });
    expect(raw.textContent).toContain('TOPIC_XDR_A');
    expect(raw.textContent).toContain('TOPIC_XDR_B');
    expect(raw.textContent).toContain('VALUE_XDR_B64');
    expect(screen.queryByRole('tabpanel', { name: 'Decoded JSON' })).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'Transaction context' }));
    const context = screen.getByRole('tabpanel', { name: 'Transaction context' });
    expect(context.textContent).toContain(event.id);
    expect(context.textContent).toContain(event.contractId);
    expect(context.textContent).toContain(event.txHash);
    expect(context.textContent).toContain('tx 2 / op 1');
  });

  it('moves between tabs with arrow, Home and End keys', () => {
    render(
      <LocaleProvider>
        <EventDetailDrawer event={event} network="testnet" onClose={() => {}} />
      </LocaleProvider>,
    );
    const decodedTab = screen.getByRole('tab', { name: 'Decoded JSON' });
    decodedTab.focus();
    fireEvent.keyDown(decodedTab, { key: 'ArrowRight' });
    const rawTab = screen.getByRole('tab', { name: 'Raw XDR' });
    expect(rawTab.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(rawTab);

    fireEvent.keyDown(rawTab, { key: 'End' });
    expect(screen.getByRole('tab', { name: 'Transaction context' }).getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: 'Decoded JSON' }).getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' });
    expect(screen.getByRole('tab', { name: 'Transaction context' }).getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(document.activeElement!, { key: 'Home' });
    expect(screen.getByRole('tab', { name: 'Decoded JSON' }).getAttribute('aria-selected')).toBe('true');
  });

  it('focuses the close button on open, closes on Escape and restores focus', () => {
    const onClose = vi.fn();
    render(<DrawerHarness onClose={onClose} />);
    const trigger = screen.getByRole('button', { name: 'open event' });
    trigger.focus();
    fireEvent.click(trigger);

    const close = screen.getByRole('button', { name: 'Close event details' });
    expect(document.activeElement).toBe(close);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('the close button closes the drawer', () => {
    const onClose = vi.fn();
    render(
      <LocaleProvider>
        <EventDetailDrawer event={event} network="testnet" onClose={onClose} />
      </LocaleProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Close event details' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
