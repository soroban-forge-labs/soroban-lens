import { useEffect, useId, useRef, useState } from 'react';
import type { LensEvent } from '../types.js';
import { formatSacAmount, prettyJson } from '../format.js';
import { useLocale } from '../i18n/index.js';
import { CopyButton } from './CopyButton.js';
import { ExplorerLink } from './ExplorerLink.js';

/** A StrKey that names an account or a contract, as opposed to any other string. */
const ADDRESS_ID = /^[GC][A-Z2-7]{55}$/;

type Tab = 'decoded' | 'raw' | 'context';

const TABS: ReadonlyArray<{ id: Tab; labelKey: 'drawerDecodedTab' | 'drawerRawTab' | 'drawerContextTab' }> = [
  { id: 'decoded', labelKey: 'drawerDecodedTab' },
  { id: 'raw', labelKey: 'drawerRawTab' },
  { id: 'context', labelKey: 'drawerContextTab' },
];

interface Props {
  event: LensEvent;
  network: string;
  onClose: () => void;
  onAddressClick?: (address: string) => void;
}

/** The decoded event without the raw XDR fields, which have their own tab. */
function decodedPayload(event: LensEvent): Record<string, unknown> {
  return {
    id: event.id,
    contractId: event.contractId,
    type: event.type,
    ledger: event.ledger,
    ledgerClosedAt: event.ledgerClosedAt,
    txHash: event.txHash,
    transactionIndex: event.transactionIndex,
    operationIndex: event.operationIndex,
    inSuccessfulContractCall: event.inSuccessfulContractCall,
    topics: event.topics,
    value: event.value,
    ...(event.typed ? { typed: event.typed } : {}),
    ...(event.decodeError ? { decodeError: event.decodeError } : {}),
    indexedAt: event.indexedAt,
  };
}

/** Side drawer showing one event's decoded payload, raw XDR and transaction context (#240). */
export function EventDetailDrawer({ event, network, onClose, onAddressClick }: Props): React.JSX.Element {
  const { t } = useLocale();
  const baseId = useId();
  const [tab, setTab] = useState<Tab>('decoded');
  const closeRef = useRef<HTMLButtonElement>(null);
  const previousFocus = useRef<Element | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const titleId = `${baseId}-title`;

  // Reset to the decoded tab only when a different event is shown; paging or a
  // live refresh for the same event must not lose the user's chosen tab.
  useEffect(() => {
    setTab('decoded');
  }, [event.id]);

  useEffect(() => {
    previousFocus.current = document.activeElement;
    closeRef.current?.focus();
    return () => {
      const previous = previousFocus.current;
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (keyEvent: KeyboardEvent): void => {
      if (keyEvent.key !== 'Escape') return;
      keyEvent.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const onTabKeyDown = (keyEvent: React.KeyboardEvent<HTMLButtonElement>, index: number): void => {
    let next: number;
    if (keyEvent.key === 'ArrowRight') next = (index + 1) % TABS.length;
    else if (keyEvent.key === 'ArrowLeft') next = (index - 1 + TABS.length) % TABS.length;
    else if (keyEvent.key === 'Home') next = 0;
    else if (keyEvent.key === 'End') next = TABS.length - 1;
    else return;
    keyEvent.preventDefault();
    const target = TABS[next]!;
    setTab(target.id);
    tabRefs.current[next]?.focus();
  };

  return (
      <aside
        className="event-drawer"
        role="dialog"
        aria-labelledby={titleId}
      >
        <header className="event-drawer-header">
          <h2 id={titleId}>{t('drawerTitle')}</h2>
          <button
            ref={closeRef}
            type="button"
            className="event-drawer-close"
            onClick={onClose}
            aria-label={t('closeDrawer')}
            title={t('closeDrawer')}
          >
            ✕
          </button>
        </header>

        <div className="event-drawer-tabs" role="tablist" aria-label={t('drawerTitle')}>
          {TABS.map((item, index) => (
            <button
              key={item.id}
              ref={(node) => {
                tabRefs.current[index] = node;
              }}
              type="button"
              role="tab"
              id={`${baseId}-tab-${item.id}`}
              className="event-drawer-tab"
              aria-selected={tab === item.id}
              aria-controls={`${baseId}-panel-${item.id}`}
              tabIndex={tab === item.id ? 0 : -1}
              onClick={() => setTab(item.id)}
              onKeyDown={(keyEvent) => onTabKeyDown(keyEvent, index)}
            >
              {t(item.labelKey)}
            </button>
          ))}
        </div>

        <div className="detail event-drawer-body">
          {!event.inSuccessfulContractCall && (
            <p className="warning">{t('failedCallWarning')}</p>
          )}
          {event.decodeError && (
            <p className="warning">{t('decodeError', { message: event.decodeError })}</p>
          )}

          <div
            role="tabpanel"
            id={`${baseId}-panel-decoded`}
            aria-labelledby={`${baseId}-tab-decoded`}
            tabIndex={0}
            hidden={tab !== 'decoded'}
          >
              {event.typed && (
                <section>
                  <h4>
                    <span className="typed-name">{event.typed.name}</span>{' '}
                    <span
                      className="muted small typed-source"
                      title={event.typed.wasmHash ? t('typedWasmHashTitle', { hash: event.typed.wasmHash }) : undefined}
                    >
                      {event.typed.source === 'stellar-asset'
                        ? t('typedSourceBuiltIn')
                        : event.typed.wasmHash
                          ? t('typedSourceWasm', { hash: `${event.typed.wasmHash.slice(0, 12)}…` })
                          : t('typedSourceOwn')}
                    </span>
                  </h4>
                  <table className="typed-fields">
                    <tbody>
                      {event.typed.fields.map((field) => (
                        <tr key={field.name}>
                          <th scope="row" className="mono">{field.name}</th>
                          <td>
                            <span className="type-tag">{field.type}</span>
                            {field.location === 'topic' && (
                              <span className="type-tag" title={t('colTopic')}>topic</span>
                            )}
                          </td>
                          <td>
                            {onAddressClick && field.type === 'Address' && typeof field.value === 'string' && ADDRESS_ID.test(field.value)
                              ? <button type="button" className="address-filter-btn mono" onClick={() => onAddressClick(field.value as string)}>{field.value as string}</button>
                              : event.typed?.source === 'stellar-asset' && field.name === 'amount' && field.type === 'i128'
                              ? <code title={String(field.value)}>{formatSacAmount(String(field.value))}</code>
                              : <code>{prettyJson(field.value)}</code>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              )}
              <pre>{prettyJson(decodedPayload(event))}</pre>
          </div>

          <div
            role="tabpanel"
            id={`${baseId}-panel-raw`}
            aria-labelledby={`${baseId}-tab-raw`}
            tabIndex={0}
            hidden={tab !== 'raw'}
          >
              <p className="muted small">{t('rawXdrDesc')}</p>
              <h5>{t('rawTopicsHeading')}</h5>
              <pre>{event.topicsXdr.join('\n')}</pre>
              <h5>{t('rawValueHeading')}</h5>
              <pre>{event.valueXdr}</pre>
          </div>

          <div
            role="tabpanel"
            id={`${baseId}-panel-context`}
            aria-labelledby={`${baseId}-tab-context`}
            tabIndex={0}
            hidden={tab !== 'context'}
          >
              <dl className="detail-meta">
                <div><dt>{t('detailEventId')}</dt><dd className="mono">{event.id} <CopyButton value={event.id} label="event ID" /></dd></div>
                <div>
                  <dt>{t('detailContract')}</dt>
                  <dd className="mono">
                    <ExplorerLink network={network} entity="contract" value={event.contractId}>
                      {event.contractId}
                    </ExplorerLink>{' '}
                    <CopyButton value={event.contractId} label="contract ID" />
                  </dd>
                </div>
                <div><dt>{t('detailLedger')}</dt><dd className="mono">{event.ledger}</dd></div>
                <div><dt>{t('detailClosedAt')}</dt><dd className="mono">{event.ledgerClosedAt}</dd></div>
                <div>
                  <dt>{t('detailTransaction')}</dt>
                  <dd className="mono">
                    <ExplorerLink network={network} entity="tx" value={event.txHash}>
                      {event.txHash}
                    </ExplorerLink>{' '}
                    <CopyButton value={event.txHash} label="transaction hash" />
                  </dd>
                </div>
                <div>
                  <dt>{t('detailPosition')}</dt>
                  <dd className="mono">
                    {t('detailPositionValue', {
                      txIndex: event.transactionIndex,
                      opIndex: event.operationIndex,
                    })}
                  </dd>
                </div>
              </dl>
          </div>
        </div>
      </aside>
  );
}
