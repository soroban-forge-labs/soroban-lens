import { classifyRpcError } from './retry.js';
const BUCKETS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
/** Distinct `contract` label values before further contracts fold into `other`. */
export const MAX_CONTRACT_LABELS = 50;
const OTHER_CONTRACT = 'other';
type RpcMethod = 'getHealth' | 'getLatestLedger' | 'getEvents' | 'getNetwork';
type Histogram = { count: number; sum: number; buckets: number[] };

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
  #durations = new Map<RpcMethod, Histogram>();
  #errors = new Map<string, number>();
  #activeProvider = 0;
  #providers = new Set<number>([0]);
  #failovers = 0;
  #providerErrors = new Map<string, number>();
  /** Latest ledger each pool provider reported at the last lag check (#353). */
  #providerLatestLedger = new Map<number, number>();
  #providerLagging = new Map<number, boolean>();
  /** Pages whose ledgers or close times went backwards, by kind (#354). */
  #ledgerOrderViolations = new Map<string, number>();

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

  rpcDuration(method: RpcMethod, seconds: number): void {
    const h = this.#durations.get(method) ?? {
      count: 0, sum: 0, buckets: BUCKETS.map(() => 0),
    };
    h.count++;
    h.sum += seconds;
    BUCKETS.forEach((bound, i) => {
      if (seconds <= bound) h.buckets[i] = (h.buckets[i] ?? 0) + 1;
    });
    this.#durations.set(method, h);
  }

  /** Counts events per contract; contracts past MAX_CONTRACT_LABELS share `other`. */
  eventsIngested(count: number, contractId: string = OTHER_CONTRACT): void {
    let label = contractId;
    if (!this.#events.has(label) && label !== OTHER_CONTRACT
      && this.#events.size - Number(this.#events.has(OTHER_CONTRACT)) >= MAX_CONTRACT_LABELS) {
      label = OTHER_CONTRACT;
    }
    this.#events.set(label, (this.#events.get(label) ?? 0) + count);
  }
  cursorRestarted(): void { this.#restarts++; }
  pageFetched(now = performance.now()): void {
    this.#lastPageFetchedAt = now;
    this.#rpcAvailable = true;
  }
  rpcExhausted(): void { this.#rpcAvailable = false; }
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

  render(): string {
    return [
      '# HELP lens_events_ingested_total Events acknowledged by the consumer, including replay.',
      '# TYPE lens_events_ingested_total counter',
      ...[...this.#events].sort(([a], [b]) => a.localeCompare(b))
        .map(([contract, count]) => `lens_events_ingested_total{contract="${contract}"} ${count}`),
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
      '# HELP lens_metrics_ready Whether a page has been acknowledged.',
      '# TYPE lens_metrics_ready gauge',
      `lens_metrics_ready ${Number(this.#ready)}`,
      '# HELP lens_rpc_errors_total Failed RPC attempts by bounded error kind.',
      '# TYPE lens_rpc_errors_total counter',
      ...[...this.#errors].sort(([a], [b]) => a.localeCompare(b))
        .map(([labels, count]) => `lens_rpc_errors_total{${labels}} ${count}`),
      '# HELP lens_rpc_request_duration_seconds RPC attempt duration excluding retry waits.',
      '# TYPE lens_rpc_request_duration_seconds histogram',
      ...[...this.#durations].sort(([a], [b]) => a.localeCompare(b)).flatMap(([method, h]) => [
        ...BUCKETS.map((bound, i) =>
          `lens_rpc_request_duration_seconds_bucket{method="${method}",le="${bound}"} ${h.buckets[i]}`),
        `lens_rpc_request_duration_seconds_bucket{method="${method}",le="+Inf"} ${h.count}`,
        `lens_rpc_request_duration_seconds_sum{method="${method}"} ${h.sum}`,
        `lens_rpc_request_duration_seconds_count{method="${method}"} ${h.count}`,
      ]),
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
      '',
    ].join('\n');
  }
}
