import type { LensEvent } from '../types.js';
import { absoluteTime, formatSacAmount, prettyJson, relativeTime, summarise, summariseTyped, topicPath, truncate } from '../format.js';
import { useLocale } from '../i18n/index.js';
import { CopyButton } from './CopyButton.js';
import { ExplorerLink } from './ExplorerLink.js';
import { PINNABLE_COLUMNS, type PinnableColumn } from '../pinnedColumns.js';

/** A StrKey that names an account or a contract, as opposed to any other string. */
const ADDRESS_ID = /^[GC][A-Z2-7]{55}$/;

interface Props {
  event: LensEvent;
  network: string;
  expanded: boolean;
  onToggleExpanded: (eventId: string) => void;
  showContract: boolean;
  onTopicClick: (topic: string) => void;
  selected: boolean;
  onToggleSelect: (id: string) => void;
  /** Show the ledger close time as an absolute timestamp instead of "3h ago". */
  absolute: boolean;
  /**
   * Move focus `delta` rows from this one (#69). The table owns this rather
   * than the row walking its siblings, because with windowing (#64) the next
   * row may not be in the DOM yet.
   */
  onNavigate: (eventId: string, delta: 1 | -1) => void;
  /** 1-based position among all loaded rows, for screen readers when only some are rendered. */
  rowIndex?: number | undefined;
  /** Set the address or contract filter by clicking an address in a decoded field (#79). */
  onAddressClick?: (address: string) => void;
  /** Open the transaction events panel for this hash (#65). */
  onTxHashClick?: (txHash: string) => void;
  /** Human-readable label for this event's contract, when available (Module 3). Full id shown on hover. */
  contractLabel?: string | undefined;
  /** Sticky-left offset per pinned column (#467); absent columns are not pinned. */
  pinnedOffsets?: Partial<Record<PinnableColumn, number>>;
  /** Rightmost pinned column, which carries the edge shadow. */
  lastPinnedColumn?: PinnableColumn | undefined;
  /** Data columns currently shown (#468); omitted means every applicable column. */
  visibleColumns?: readonly PinnableColumn[];
}

/** One table row, expanding in place to show the full decoded payload. */
export function EventRow({
  event, network, expanded, onToggleExpanded, showContract, onTopicClick, selected, onToggleSelect, absolute,
  onNavigate, rowIndex, onAddressClick, onTxHashClick, contractLabel, pinnedOffsets = {}, lastPinnedColumn,
  visibleColumns,
}: Props): React.JSX.Element {
  const { t } = useLocale();
  const anyPinned = Object.keys(pinnedOffsets).length > 0;
  const columnsShown: readonly PinnableColumn[] = visibleColumns
    ?? (showContract ? PINNABLE_COLUMNS : PINNABLE_COLUMNS.filter((c) => c !== 'contract'));
  const shows = (column: PinnableColumn): boolean => columnsShown.includes(column);
  // Pinned cells stick at the offset the table computed; DOM order is
  // unchanged, so windowing and keyboard navigation see the same row (#467).
  const pinnedCell = (column: PinnableColumn): { className: string; style?: { left: number } } => {
    const left = pinnedOffsets[column];
    return {
      className: `col-${column}${left !== undefined ? ' is-pinned' : ''}${column === lastPinnedColumn ? ' is-pinned-last' : ''}`,
      ...(left !== undefined ? { style: { left } } : {}),
    };
  };
  const firstTopic = event.topics[0];
  const topicLabel = firstTopic ? summarise(firstTopic) : '—';
  const onKeyDown = (keyEvent: React.KeyboardEvent<HTMLTableRowElement>): void => {
    if (keyEvent.target !== keyEvent.currentTarget) return;

    if (keyEvent.key === 'ArrowDown' || keyEvent.key === 'ArrowUp') {
      keyEvent.preventDefault();
      onNavigate(event.id, keyEvent.key === 'ArrowDown' ? 1 : -1);
    } else if (keyEvent.key === 'Enter' || keyEvent.key === ' ') {
      keyEvent.preventDefault();
      onToggleExpanded(event.id);
    } else if (keyEvent.key === 'Escape' && expanded) {
      keyEvent.preventDefault();
      onToggleExpanded(event.id);
    }
  };

  return (
    <>
      <tr
        className={`event-row${expanded ? ' is-expanded' : ''}${event.inSuccessfulContractCall ? '' : ' is-failed'}`}
        onKeyDown={onKeyDown}
        role="row"
        tabIndex={0}
        data-event-id={event.id}
        {...(rowIndex !== undefined ? { 'aria-rowindex': rowIndex } : {})}
      >
        <td className={`col-select${anyPinned ? ' is-pinned' : ''}`} {...(anyPinned ? { style: { left: 0 } } : {})} onClick={(e) => e.stopPropagation()}>
          <input
            type="checkbox"
            checked={selected}
            onChange={() => onToggleSelect(event.id)}
            aria-label={`Select event at ledger ${event.ledger} to compare`}
            title="Select to compare"
          />
        </td>
        <td className={`col-toggle${anyPinned ? ' is-pinned' : ''}`} {...(anyPinned ? { style: { left: 30 } } : {})}>
          <button
            type="button"
            aria-label={expanded ? 'Collapse event details' : 'Expand event details'}
            aria-expanded={expanded}
            onClick={() => onToggleExpanded(event.id)}
          >
            {expanded ? '▾' : '▸'}
          </button>
        </td>
        {shows('ledger') && (
        <td {...pinnedCell('ledger')}>
          <span className="mono">{event.ledger}</span>
          <span className="muted small">
            {absolute ? (
              <span className="timestamp-absolute" title={event.ledgerClosedAt}>{absoluteTime(event.ledgerClosedAt)}</span>
            ) : (
              <span title={event.ledgerClosedAt}>{relativeTime(event.ledgerClosedAt)}</span>
            )}
          </span>
          <div className="mobile-copy-actions">
            {showContract && <CopyButton value={event.contractId} label="contract ID" />}
            <CopyButton value={event.txHash} label="transaction hash" />
          </div>
          <div className="row-event-copy"><span className="muted small">Event ID</span> <CopyButton value={event.id} label="event ID" /></div>
        </td>
        )}
        {showContract && shows('contract') && (
          <td {...pinnedCell('contract')} title={event.contractId}>
            <span className="mono">{contractLabel ?? truncate(event.contractId)}</span>
            <CopyButton value={event.contractId} label="contract ID" />
          </td>
        )}
        {shows('topic') && (
        <td {...pinnedCell('topic')}>
          <button
            type="button"
            className="topic-chip"
            title={t('filterByTopic', { topic: topicLabel })}
            onClick={(e) => {
              e.stopPropagation();
              onTopicClick(topicLabel);
            }}
          >
            {topicLabel}
          </button>
          {event.topics.length > 1 && (
            <span className="muted small" title={topicPath(event.topics)}>
              {t('additionalTopics', { count: event.topics.length - 1 })}
            </span>
          )}
        </td>
        )}
        {shows('value') && (
        <td {...pinnedCell('value')}>
          {event.typed ? (
            <>
              <span className="type-tag type-tag-typed" title={t('typedSourceOwn')}>
                {event.typed.name}
              </span>
              <span className="mono">{summariseTyped(event.typed)}</span>
            </>
          ) : (
            <>
              <span className="type-tag">{event.value.type}</span>
              <span className="mono">{summarise(event.value)}</span>
            </>
          )}
        </td>
        )}
        {shows('tx') && (
        <td {...pinnedCell('tx')} title={event.txHash}>
          {onTxHashClick ? (
            <button
              type="button"
              className="link-button mono"
              onClick={() => onTxHashClick(event.txHash)}
              title="Show all events for this transaction"
            >
              {truncate(event.txHash, 6, 6)}
            </button>
          ) : (
            <ExplorerLink network={network} entity="tx" value={event.txHash} title="Open this transaction in a block explorer">
              <span className="mono">{truncate(event.txHash, 6, 6)}</span>
            </ExplorerLink>
          )}
          <CopyButton value={event.txHash} label="transaction hash" />
        </td>
        )}
      </tr>

      {expanded && (
        <tr className="detail-row" data-detail-for={event.id}>
          <td colSpan={columnsShown.length + 2}>
            <div className="detail">
              {!event.inSuccessfulContractCall && (
                <p className="warning">{t('failedCallWarning')}</p>
              )}
              {event.decodeError && (
                <p className="warning">{t('decodeError', { message: event.decodeError })}</p>
              )}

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

              <section>
                <h4>{t('topicsHeading')}</h4>
                <ol className="topic-list">
                  {event.topics.map((topic, i) => {
                    // Account and contract addresses are the identifiers worth
                    // leaving the app for; everything else is just data.
                    const address = typeof topic.value === 'string' && ADDRESS_ID.test(topic.value)
                      ? topic.value
                      : null;
                    return (
                      <li key={i}>
                        <span className="type-tag">{topic.type}</span>
                        <code>
                          {address ? (
                            <ExplorerLink
                              network={network}
                              entity={address.startsWith('G') ? 'account' : 'contract'}
                              value={address}
                            >
                              {address}
                            </ExplorerLink>
                          ) : prettyJson(topic.value)}
                        </code>
                      </li>
                    );
                  })}
                </ol>
              </section>

              <section>
                <h4>
                  {t('valueHeading')}{' '}
                  <span className="type-tag">{event.value.type}</span>
                </h4>
                <pre>{prettyJson(event.value.value)}</pre>
              </section>

              <details className="raw">
                <summary>{t('rawXdr')}</summary>
                <p className="muted small">{t('rawXdrDesc')}</p>
                <h5>{t('rawTopicsHeading')}</h5>
                <pre>{event.topicsXdr.join('\n')}</pre>
                <h5>{t('rawValueHeading')}</h5>
                <pre>{event.valueXdr}</pre>
              </details>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
// Component for displaying individual event rows in the table
