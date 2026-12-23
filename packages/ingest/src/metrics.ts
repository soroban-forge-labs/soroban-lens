import { classifyRpcError } from './retry.js';
const BUCKETS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
/** Distinct `contract` label values before further contracts fold into `other`. */
export const MAX_CONTRACT_LABELS = 50;
const OTHER_CONTRACT = 'other';
type RpcMethod = 'getHealth' | 'getLatestLedger' | 'getEvents' | 'getNetwork' | 'getLedgers';
type Histogram = { count: number; sum: number; buckets: number[] };
/** Label value for an endpoint nobody named, e.g. a client built without a URL. */
const UNKNOWN_ENDPOINT = 'unknown';

/** Process-local metrics; event counts include at-least-once replay. */
export class IngestMetrics {
  #events = new Map<string, number>();
  #restarts = 0;
  #ledger = 0;
  #latest = 0;
  #stalled = false;
  #ready = false;
  #lastPageFetchedAt: number | undefined;
  #rpcAvailable = true;
  /** Keyed by the rendered `method="…",endpoint="…"` label pair (#350). */
  #durations = new Map<string, Histogram>();
  #deduplicated = new Map<string, number>();
  #rateLimitWaits = 0;
  #rateLimitWaitSeconds = 0;
  #errors = new Map<string, number>();
  #activeProvider = 0;
  #providers = new Set<number>([0]);
  #failovers = 0;
  #providerErrors = new Map<string, number>();
  #streamModeTransitions = new Map<'live' | 'backfill', number>();
  #streamMode: 'live' | 'backfill' = 'backfill';
  #lastSeenTip = 0;
  #lastSeenTipStale = false;
  #protocolVersion: string | undefined;
  #protocolVersionChanges = 0;
  /** Latest ledger each pool provider reported at the last lag check (#353). */
  #providerLatestLedger = new Map<number, number>();
  #providerLagging = new Map<number, boolean>();
  /** Pages whose ledgers or close times went backwards, by kind (#354). */
  #ledgerOrderViolations = new Map<string, number>();
  #queueDepth = 0;

  /** Bounded fetch-to-write queue depth (#371). */
  setQueueDepth(depth: number): void { this.#queueDepth = depth; }

  /** Alias of {@link setQueueDepth}, used by the poller's bounded queue. */
  queueDepth(depth: number): void { this.setQueueDepth(depth); }

  /** RPC pool (#322): which provider index is serving. Labels carry the index, never the URL. */
  setActiveProvider(index: number, _label: string): void {
    this.#activeProvider = index;
    this.#providers.add(index);
  }
  incFailover(_from: string, _to: string): void { this.#failovers++; }
  incProviderError(label: string): void {
    this.#providerErrors.set(label, (this.#providerErrors.get(label) ?? 0) + 1);
  }
  /** Lag check (#353): a provider's latest ledger, and whether it trails the best. */
  setProviderLatestLedger(index: number, ledger: number, lagging: boolean): void {
    this.#providerLatestLedger.set(index, ledger);
    this.#providerLagging.set(index, lagging);
  }
  /** A page whose ledger sequence or close time went backwards (#354). */
  ledgerOrderViolation(kind: 'ledger' | 'close_time', count = 1): void {
    this.#ledgerOrderViolations.set(kind, (this.#ledgerOrderViolations.get(kind) ?? 0) + count);
  }

  rpcError(method: RpcMethod, error: unknown): void {
    // Same classifier the retry decision uses, so the two never disagree.
    const { kind } = classifyRpcError(error);
    const key = `method="${method}",kind="${kind}"`;
    this.#errors.set(key, (this.#errors.get(key) ?? 0) + 1);
  }

  /**
   * One RPC attempt's duration (#350). `endpoint` is the provider's host, never
   * its full URL: paths and query strings often carry API keys.
   */
  rpcDuration(method: RpcMethod, seconds: number, endpoint: string = UNKNOWN_ENDPOINT): void {
    const key = `method="${method}",endpoint="${escapeLabel(endpoint)}"`;
    const h = this.#durations.get(key) ?? {
      count: 0, sum: 0, buckets: BUCKETS.map(() => 0),
    };
    h.count++;
    h.sum += seconds;
    BUCKETS.forEach((bound, i) => {
      if (seconds <= bound) h.buckets[i] = (h.buckets[i] ?? 0) + 1;
    });
    this.#durations.set(key, h);
  }

  /**
   * A request that waited for the shared RPC rate limit (#348). Requests that
   * got a token at once are not counted, so the counter shows throttling only.
   */
  rpcRateLimitWait(seconds: number): void {
    if (seconds <= 0) return;
    this.#rateLimitWaits++;
    this.#rateLimitWaitSeconds += seconds;
  }

  /** Events the poller dropped as duplicates (#351), with the same label cap as ingestion. */
  eventsDeduplicated(count: number, contractId: string = OTHER_CONTRACT): void {
    if (count <= 0) return;
    const label = boundedContractLabel(this.#deduplicated, contractId);
    this.#deduplicated.set(label, (this.#deduplicated.get(label) ?? 0) + count);
  }

  /** Counts events per contract; contracts past MAX_CONTRACT_LABELS share `other`. */
  eventsIngested(count: number, contractId: string = OTHER_CONTRACT): void {
    const label = boundedContractLabel(this.#events, contractId);
    this.#events.set(label, (this.#events.get(label) ?? 0) + count);
  }
  cursorRestarted(): void { this.#restarts++; }
  pageFetched(now = performance.now()): void {
    this.#lastPageFetchedAt = now;
    this.#rpcAvailable = true;
  }
  rpcExhausted(): void { this.#rpcAvailable = false; }
  #pageRetries = 0;
  #txSourceLookups = 0;
  /** A page's handler failed and the page is being fetched again (#364). */
  pageRetried(): void { this.#pageRetries++; }
  /** One `getTransaction` call made to find a transaction's source account (#358). */
  txSourceLookup(): void { this.#txSourceLookups++; }
  isReady(maxAgeMs: number, now = performance.now()): boolean {
    return this.#rpcAvailable && this.#lastPageFetchedAt !== undefined &&
      now - this.#lastPageFetchedAt <= maxAgeMs;
  }
  progress(ledger: number, latestLedger: number): void {
    this.#ledger = ledger;
    this.#latest = latestLedger;
    this.#ready = true;
  }

  rpcStalled(stalled: boolean): void { this.#stalled = stalled; }

  /** Counts a backfill/live transition (#381). */
  streamModeChanged(to: 'live' | 'backfill'): void {
    this.#streamMode = to;
    this.#streamModeTransitions.set(to, (this.#streamModeTransitions.get(to) ?? 0) + 1);
  }

  /** Remembers the last observed network tip so lag survives a restart (#382). */
  setLastSeenTip(tip: number, stale: boolean): void {
    this.#lastSeenTip = tip;
    this.#lastSeenTipStale = stale;
  }

  /** Records the network protocol version, counting changes (#384). */
  setProtocolVersion(version: string): void {
    if (this.#protocolVersion !== undefined && this.#protocolVersion !== version) {
      this.#protocolVersionChanges++;
    }
    this.#protocolVersion = version;
  }

  render(): string {
    return [
      '# HELP lens_events_ingested_total Events acknowledged by the consumer, including replay.',
      '# TYPE lens_events_ingested_total counter',
      ...[...this.#events].sort(([a], [b]) => a.localeCompare(b))
        .map(([contract, count]) => `lens_events_ingested_total{contract="${contract}"} ${count}`),
      '# HELP lens_events_deduplicated_total Events dropped as duplicates within a page or across pages.',
      '# TYPE lens_events_deduplicated_total counter',
      ...[...this.#deduplicated].sort(([a], [b]) => a.localeCompare(b))
        .map(([contract, count]) => `lens_events_deduplicated_total{contract="${contract}"} ${count}`),
      '# HELP lens_cursor_restarts_total Cursor restarts after retention gaps.',
      '# TYPE lens_cursor_restarts_total counter',
      `lens_cursor_restarts_total ${this.#restarts}`,
      '# HELP lens_current_ledger Last acknowledged ledger or scanned tip on an empty page.',
      '# TYPE lens_current_ledger gauge',
      `lens_current_ledger ${this.#ledger}`,
      '# HELP lens_latest_ledger Latest ledger reported by the RPC node.',
      '# TYPE lens_latest_ledger gauge',
      `lens_latest_ledger ${this.#latest}`,
      '# HELP lens_rpc_stalled Whether the RPC node tip has stopped advancing beyond the configured threshold.',
      '# TYPE lens_rpc_stalled gauge',
      `lens_rpc_stalled ${Number(this.#stalled)}`,
      '# HELP lens_page_retries_total Pages fetched again from their starting cursor after storing them failed.',
      '# TYPE lens_page_retries_total counter',
      `lens_page_retries_total ${this.#pageRetries}`,
      '# HELP lens_tx_source_lookups_total getTransaction calls made to record transaction source accounts.',
      '# TYPE lens_tx_source_lookups_total counter',
      `lens_tx_source_lookups_total ${this.#txSourceLookups}`,
      '# HELP lens_metrics_ready Whether a page has been acknowledged.',
      '# TYPE lens_metrics_ready gauge',
      `lens_metrics_ready ${Number(this.#ready)}`,
      '# HELP lens_rpc_errors_total Failed RPC attempts by bounded error kind.',
      '# TYPE lens_rpc_errors_total counter',
      ...[...this.#errors].sort(([a], [b]) => a.localeCompare(b))
        .map(([labels, count]) => `lens_rpc_errors_total{${labels}} ${count}`),
      '# HELP lens_rpc_request_duration_seconds RPC attempt duration excluding retry waits.',
      '# TYPE lens_rpc_request_duration_seconds histogram',
      ...[...this.#durations].sort(([a], [b]) => a.localeCompare(b)).flatMap(([labels, h]) => [
        ...BUCKETS.map((bound, i) =>
          `lens_rpc_request_duration_seconds_bucket{${labels},le="${bound}"} ${h.buckets[i]}`),
        `lens_rpc_request_duration_seconds_bucket{${labels},le="+Inf"} ${h.count}`,
        `lens_rpc_request_duration_seconds_sum{${labels}} ${h.sum}`,
        `lens_rpc_request_duration_seconds_count{${labels}} ${h.count}`,
      ]),
      '# HELP lens_rpc_rate_limit_waits_total RPC requests that waited for the shared requests-per-second limit.',
      '# TYPE lens_rpc_rate_limit_waits_total counter',
      `lens_rpc_rate_limit_waits_total ${this.#rateLimitWaits}`,
      '# HELP lens_rpc_rate_limit_wait_seconds_total Time RPC requests spent waiting for the shared requests-per-second limit.',
      '# TYPE lens_rpc_rate_limit_wait_seconds_total counter',
      `lens_rpc_rate_limit_wait_seconds_total ${this.#rateLimitWaitSeconds}`,
      '# HELP lens_rpc_active_provider 1 for the RPC provider index currently serving requests.',
      '# TYPE lens_rpc_active_provider gauge',
      ...[...this.#providers].sort((a, b) => a - b)
        .map((i) => `lens_rpc_active_provider{index="${i}"} ${Number(i === this.#activeProvider)}`),
      '# HELP lens_rpc_failovers_total Times the pool switched away from the active provider.',
      '# TYPE lens_rpc_failovers_total counter',
      `lens_rpc_failovers_total ${this.#failovers}`,
      '# HELP lens_rpc_provider_errors_total Failed attempts per provider index.',
      '# TYPE lens_rpc_provider_errors_total counter',
      ...[...this.#providerErrors].sort(([a], [b]) => a.localeCompare(b))
        .map(([index, count]) => `lens_rpc_provider_errors_total{index="${index}"} ${count}`),
      '# HELP lens_stream_mode_transitions_total Transitions between backfill and live mode.',
      '# TYPE lens_stream_mode_transitions_total counter',
      ...(['backfill', 'live'] as const)
        .map((to) => `lens_stream_mode_transitions_total{to="${to}"} ${this.#streamModeTransitions.get(to) ?? 0}`),
      '# HELP lens_stream_mode Current stream mode: 0=backfill, 1=live.',
      '# TYPE lens_stream_mode gauge',
      `lens_stream_mode ${Number(this.#streamMode === 'live')}`,
      '# HELP lens_last_seen_tip Last observed network tip persisted across restarts.',
      '# TYPE lens_last_seen_tip gauge',
      `lens_last_seen_tip ${this.#lastSeenTip}`,
      '# HELP lens_last_seen_tip_stale Whether the last seen tip predates the current process.',
      '# TYPE lens_last_seen_tip_stale gauge',
      `lens_last_seen_tip_stale ${Number(this.#lastSeenTipStale)}`,
      '# HELP lens_protocol_version_changes_total Times the network protocol version changed.',
      '# TYPE lens_protocol_version_changes_total counter',
      `lens_protocol_version_changes_total ${this.#protocolVersionChanges}`,
      '# HELP lens_protocol_version_info Network protocol version reported by the RPC node.',
      '# TYPE lens_protocol_version_info gauge',
      ...(this.#protocolVersion === undefined
        ? []
        : [`lens_protocol_version_info{version="${this.#protocolVersion}"} 1`]),
      '# HELP lens_rpc_provider_latest_ledger Latest ledger each RPC provider reported at the last lag check.',
      '# TYPE lens_rpc_provider_latest_ledger gauge',
      ...[...this.#providerLatestLedger].sort(([a], [b]) => a - b)
        .map(([index, ledger]) => `lens_rpc_provider_latest_ledger{index="${index}"} ${ledger}`),
      '# HELP lens_rpc_provider_lagging 1 while an RPC provider trails the best by more than the lag threshold.',
      '# TYPE lens_rpc_provider_lagging gauge',
      ...[...this.#providerLagging].sort(([a], [b]) => a - b)
        .map(([index, lagging]) => `lens_rpc_provider_lagging{index="${index}"} ${Number(lagging)}`),
      '# HELP lens_ledger_order_violations_total getEvents pages whose ledger sequence or close time went backwards.',
      '# TYPE lens_ledger_order_violations_total counter',
      ...(['close_time', 'ledger'] as const)
        .map((kind) => `lens_ledger_order_violations_total{kind="${kind}"} ${this.#ledgerOrderViolations.get(kind) ?? 0}`),
      '# HELP lens_ingest_queue_depth Items waiting in the bounded fetch-to-write queue.',
      '# TYPE lens_ingest_queue_depth gauge',
      `lens_ingest_queue_depth ${this.#queueDepth}`,
      '',
    ].join('\n');
  }
}

/** A contract's label, folding contracts past MAX_CONTRACT_LABELS into `other`. */
function boundedContractLabel(counts: Map<string, number>, contractId: string): string {
  if (counts.has(contractId) || contractId === OTHER_CONTRACT) return contractId;
  const distinct = counts.size - Number(counts.has(OTHER_CONTRACT));
  return distinct >= MAX_CONTRACT_LABELS ? OTHER_CONTRACT : contractId;
}

/** Prometheus label values escape backslash, double quote and newline. */
function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}
