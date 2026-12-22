import type { EventBatch, RetentionState } from './types.js';
import { LensRpcClient, type GetEventsArgs, type RpcClientOptions } from './rpc-client.js';
import { rpcHost } from './page-order.js';

export interface RpcPoolOptions extends Omit<RpcClientOptions, 'rpcUrl'> {
  rpcUrls: string[];
  failureThreshold?: number;
  recoveryCheckMs?: number;
  /**
   * How far a provider may trail the best one, in ledgers, before it is
   * deprioritised (#353). Default 10 (about 50 seconds).
   */
  maxLagLedgers?: number;
  /** How often the pool compares every provider's latest ledger. Default 30s; 0 disables. */
  lagCheckMs?: number;
  /** Where lag warnings go. */
  onWarning?: (message: string) => void;
  /** Builds one provider's client; tests pass fakes. */
  createClient?: (rpcUrl: string) => PoolMember;
  now?: () => number;
}

/** What the pool asks of each provider's client. `LensRpcClient` satisfies it. */
export type PoolMember = Pick<
  LensRpcClient,
  'health' | 'getNetwork' | 'retention' | 'latestLedger' | 'clockSkew' | 'getEvents'
>;

/** One provider's standing at a lag check (#353). */
export interface EndpointLag {
  index: number;
  /** Host and port only: a provider URL's path or query can hold an API key. */
  label: string;
  /** Undefined when the provider did not answer. */
  latestLedger: number | undefined;
  /** Ledgers behind the best provider. */
  behind: number | undefined;
  lagging: boolean;
}

export const DEFAULT_MAX_LAG_LEDGERS = 10;
export const DEFAULT_LAG_CHECK_MS = 30_000;

/** Minimal metrics sink so the pool can report failover state without a hard dep. */
export interface RpcPoolMetrics {
  setActiveProvider(index: number, label: string): void;
  incFailover(from: string, to: string): void;
  incProviderError(label: string): void;
  setProviderLatestLedger?(index: number, ledger: number, lagging: boolean): void;
}

/** Redact credentials and API keys from an RPC URL, keeping only scheme/host/path. */
export function redactRpcUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    url.search = '';
    return url.toString();
  } catch {
    return raw.replace(/\/\/[^@/]*@/, '//').replace(/\?.*$/, '');
  }
}

/** Ordered provider pool. A provider switch deliberately overlaps by ledger. */
export class FailoverRpcClient {
  rpcUrl: string;
  readonly #options: RpcPoolOptions;
  #clients: PoolMember[];
  #urls: string[];
  #labels: string[];
  readonly #threshold: number;
  readonly #recoveryMs: number;
  readonly #metrics?: RpcPoolMetrics;
  #active = 0;
  #errors = 0;
  #lastRecoveryCheck = 0;
  readonly #maxLag: number;
  readonly #lagCheckMs: number;
  readonly #warn: (message: string) => void;
  readonly #now: () => number;
  /** Providers trailing the best at the last lag check. */
  #lagging = new Set<number>();
  #lastLagCheck: number | undefined;
  #lagCheck: Promise<EndpointLag[]> | undefined;
  constructor(options: RpcPoolOptions & { metrics?: RpcPoolMetrics }) {
    if (options.rpcUrls.length === 0) throw new Error('at least one RPC URL is required');
    this.#options = options;
    this.#urls = [...new Set(options.rpcUrls)];
    this.#labels = this.#urls.map(redactRpcUrl);
    this.#maxLag = Math.max(0, options.maxLagLedgers ?? DEFAULT_MAX_LAG_LEDGERS);
    this.#lagCheckMs = Math.max(0, options.lagCheckMs ?? DEFAULT_LAG_CHECK_MS);
    this.#warn = options.onWarning ?? (() => {});
    this.#now = options.now ?? Date.now;
    const { rpcUrls: _rpcUrls, failureThreshold: _failureThreshold, recoveryCheckMs: _recoveryCheckMs, metrics: _metrics, ...clientOptions } = options;
    this.#clients = this.#urls.map((rpcUrl) =>
      options.createClient ? options.createClient(rpcUrl) : new LensRpcClient({ ...clientOptions, rpcUrl }));
    this.#threshold = Math.max(1, options.failureThreshold ?? 3);
    this.#recoveryMs = Math.max(0, options.recoveryCheckMs ?? 10_000);
    this.#metrics = options.metrics;
    this.rpcUrl = this.#urls.join(',');
    this.#metrics?.setActiveProvider(this.#active, this.#labels[this.#active]!);
  }
  /**
   * Rebuild the underlying clients with fresh URLs/headers and swap them in
   * atomically. Used on SIGHUP to rotate RPC credentials without a restart.
   * The active provider index is preserved where possible.
   */
  reload(options: { rpcUrls: string[]; headers?: Record<string, string> }): void {
    if (options.rpcUrls.length === 0) throw new Error('at least one RPC URL is required');
    const urls = [...new Set(options.rpcUrls)];
    const labels = urls.map(redactRpcUrl);
    const clients: PoolMember[] = urls.map((rpcUrl) =>
      this.#options.createClient
        ? this.#options.createClient(rpcUrl)
        : new LensRpcClient({ ...this.#options, rpcUrl, headers: options.headers }));
    // Preserve the active provider index where possible; clamp if the pool shrank.
    const nextActive = Math.min(this.#active, clients.length - 1);
    this.#urls = urls;
    this.#labels = labels;
    this.#clients = clients;
    this.#active = nextActive;
    this.#errors = 0;
    this.#lastRecoveryCheck = 0;
    this.rpcUrl = urls.join(',');
    this.#metrics?.setActiveProvider(this.#active, this.#labels[this.#active]!);
  }
  get providerUrl(): string { return this.#urls[this.#active]!; }
  get providerIndex(): number { return this.#active; }
  /** Redacted label for the active provider, safe to persist and expose in /status. */
  get providerLabel(): string { return this.#labels[this.#active]!; }
  async health(): Promise<Awaited<ReturnType<LensRpcClient['health']>>> {
    return this.#request((client) => client.health());
  }
  async getNetwork(): Promise<Awaited<ReturnType<LensRpcClient['getNetwork']>>> {
    return this.#request((client) => client.getNetwork());
  }
  async retention(): Promise<RetentionState> { return this.#request((client) => client.retention()); }
  async latestLedger(): Promise<number> { return this.#request((client) => client.latestLedger()); }
  async clockSkew(options: Parameters<LensRpcClient['clockSkew']>[0] = {}): ReturnType<LensRpcClient['clockSkew']> { return this.#request((client) => client.clockSkew(options)); }
  async getEvents(args: GetEventsArgs & { fallbackLedger?: number }): Promise<EventBatch> {
    this.#maybeCheckLag();
    await this.#tryRecoverPrimary();
    const active = this.#clients[this.#active]!;
    try {
      const result = await active.getEvents(args);
      this.#errors = 0;
      return result;
    } catch (firstError) {
      this.#errors++;
      this.#metrics?.incProviderError(String(this.#active));
      if (this.#errors < this.#threshold || this.#clients.length === 1) throw firstError;
      const old = this.providerUrl;
      this.#active = this.#nextProvider();
      this.#errors = 0;
      this.#metrics?.incFailover(this.#labels[(this.#active - 1 + this.#clients.length) % this.#clients.length]!, this.#labels[this.#active]!);
      this.#metrics?.setActiveProvider(this.#active, this.#labels[this.#active]!);
      const next = this.#clients[this.#active]!;
      // Cursors are opaque and may be node-local. First try the cursor on the
      // replacement, then retry from the last committed ledger with overlap.
      if (args.cursor) {
        try { return await next.getEvents(args); } catch { /* fall through */ }
        if (args.fallbackLedger !== undefined) {
          return next.getEvents({ ...args, cursor: undefined, startLedger: args.fallbackLedger });
        }
      }
      this.#lastRecoveryCheck = Date.now();
      throw new Error(`RPC provider ${redactRpcUrl(old)} failed over to ${this.providerLabel}; retrying: ${message(firstError)}`);
    }
  }
  async #request<T>(call: (client: PoolMember) => Promise<T>): Promise<T> {
    this.#maybeCheckLag();
    await this.#tryRecoverPrimary();
    try { const value = await call(this.#clients[this.#active]!); this.#errors = 0; return value; }
    catch (error) {
      this.#errors++;
      this.#metrics?.incProviderError(String(this.#active));
      if (this.#errors >= this.#threshold && this.#clients.length > 1) {
        const from = this.#active;
        this.#active = this.#nextProvider();
        this.#metrics?.incFailover(this.#labels[from]!, this.#labels[this.#active]!);
        this.#metrics?.setActiveProvider(this.#active, this.#labels[this.#active]!);
      }
      throw error;
    }
  }
  async #tryRecoverPrimary(): Promise<void> {
    // A primary that trails the others stays deprioritised until it catches up (#353).
    if (this.#active === 0 || this.#lagging.has(0) || Date.now() - this.#lastRecoveryCheck < this.#recoveryMs) return;
    this.#lastRecoveryCheck = Date.now();
    try {
      await this.#clients[0]!.health();
      const from = this.#active;
      this.#active = 0;
      this.#errors = 0;
      this.#metrics?.incFailover(this.#labels[from]!, this.#labels[0]!);
      this.#metrics?.setActiveProvider(0, this.#labels[0]!);
    } catch { /* primary remains unavailable */ }
  }

  /** Indexes of providers that trailed the best at the last lag check (#353). */
  get laggingProviders(): number[] { return [...this.#lagging].sort((a, b) => a - b); }

  /**
   * Compare every provider's latest ledger (#353). A provider more than
   * `maxLagLedgers` behind the best is deprioritised: the pool moves off it
   * if it is active, failover skips it while another provider is current, and
   * a lagging primary is not switched back to. It is warned about once when it
   * falls behind and once when it catches up. A provider that does not answer
   * keeps its previous standing; errors are the failover logic's business.
   */
  async checkEndpointLag(): Promise<EndpointLag[]> {
    this.#lastLagCheck = this.#now();
    const ledgers = await Promise.all(
      this.#clients.map((client) => client.latestLedger().then((n) => n, () => undefined)),
    );
    const answered = ledgers.filter((n): n is number => n !== undefined);
    if (answered.length === 0) return [];
    const best = Math.max(...answered);
    const report = ledgers.map((latestLedger, index): EndpointLag => {
      const behind = latestLedger === undefined ? undefined : best - latestLedger;
      const lagging = behind === undefined ? this.#lagging.has(index) : behind > this.#maxLag;
      return { index, label: rpcHost(this.#urls[index]!), latestLedger, behind, lagging };
    });
    for (const r of report) {
      if (r.latestLedger !== undefined) this.#metrics?.setProviderLatestLedger?.(r.index, r.latestLedger, r.lagging);
      if (r.lagging && !this.#lagging.has(r.index)) {
        // Index and host only: a provider URL's path or query often holds an API key.
        this.#warn(
          `RPC provider ${r.index} (${rpcHost(this.#urls[r.index]!)}) is ${r.behind} ledgers behind the best (${best}), over the ` +
            `${this.#maxLag}-ledger threshold; deprioritising it until it catches up`,
        );
      } else if (!r.lagging && this.#lagging.has(r.index)) {
        this.#warn(`RPC provider ${r.index} (${rpcHost(this.#urls[r.index]!)}) has caught up (ledger ${r.latestLedger}, best ${best})`);
      }
    }
    this.#lagging = new Set(report.filter((r) => r.lagging).map((r) => r.index));
    // Move off a lagging provider when a current one exists.
    if (this.#lagging.has(this.#active) && this.#lagging.size < this.#clients.length) {
      const from = this.#active;
      this.#active = this.#nextProvider(-1);
      this.#errors = 0;
      this.#metrics?.incFailover(this.#labels[from]!, this.#labels[this.#active]!);
      this.#metrics?.setActiveProvider(this.#active, this.#labels[this.#active]!);
    }
    return report;
  }

  /** Starts a lag check when one is due, without making the caller wait for it. */
  #maybeCheckLag(): void {
    if (this.#clients.length < 2 || this.#lagCheckMs === 0 || this.#lagCheck) return;
    if (this.#lastLagCheck !== undefined && this.#now() - this.#lastLagCheck < this.#lagCheckMs) return;
    this.#lagCheck = this.checkEndpointLag().finally(() => { this.#lagCheck = undefined; });
    this.#lagCheck.catch(() => undefined);
  }

  /**
   * The provider to move to: the next in order that is not lagging, or simply
   * the next when every other provider lags. `after = -1` starts from index 0.
   */
  #nextProvider(after = this.#active): number {
    const n = this.#clients.length;
    for (let step = 1; step <= n; step++) {
      const i = (after + step + n) % n;
      if (i !== this.#active && !this.#lagging.has(i)) return i;
    }
    return (this.#active + 1) % n;
  }
}
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
