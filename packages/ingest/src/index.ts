/**
 * Module 1 — Ingestion & RPC Client.
 *
 * Public surface. Anything not re-exported here is internal and may change
 * without notice.
 */
export type {
  RawEvent,
  EventBatch,
  EventFilter,
  PollerOptions,
  RetentionState,
  TopicSegment,
  EventType,
  ChunkCursor,
  ChunkState,
} from './types.js';

export { findOrderViolations, describeOrderViolations } from './page-order.js';
export type { OrderViolation } from './page-order.js';
export {
  FileFactoryChildStore,
  MemoryFactoryChildStore,
  FactorySpecError,
  childFromEvent,
  parseFactorySpec,
  parseFactorySpecs,
} from './factory.js';
export type { FactoryChild, FactoryChildStore, FactoryConfig } from './factory.js';
export { DEFAULT_LAG_CHECK_MS, DEFAULT_MAX_LAG_LEDGERS } from './rpc-pool.js';
export type { EndpointLag, PoolMember } from './rpc-pool.js';
export {
  LensRpcClient,
  buildFilters,
  compareRawEvents,
  MAX_PAGE_SIZE,
  MAX_CONTRACT_IDS_PER_FILTER,
  DEFAULT_RPC_REQUEST_TIMEOUT_MS,
} from './rpc-client.js';
export type {
  RpcClientOptions,
  RpcTransportOptions,
  GetEventsArgs,
  GetEventsChunkedArgs,
  ChunkedEventBatch,
} from './rpc-client.js';

export {
  EventPoller,
  NetworkPassphraseMismatchError,
  defaultCursorKey,
  contractCursorKey,
  ingestionLag,
  APPROX_LEDGER_SECONDS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_MAX_POLL_INTERVAL_MS,
  DEFAULT_POLL_JITTER,
  ARCHIVE_BACKFILL_WINDOW_LEDGERS,
  jitteredInterval,
  DEFAULT_SUMMARY_INTERVAL_MS,
} from './poller.js';
export type {
  PollerDeps,
  PollerProgress,
  PollerPollProgress,
  ArchiveEventSource,
  IngestGap,
  StreamFailure,
  SummaryLogEntry,
} from './poller.js';
export { backfillProgress, DEFAULT_PROGRESS_LOG_EVERY_PAGES } from './poller.js';
export type { Clock } from './clock.js';
export { systemClock, FakeClock } from './clock.js';
export { DEFAULT_LIVE_LAG_THRESHOLD, DEFAULT_VERSION_CHECK_INTERVAL_MS } from './poller.js';
export type { StreamMode, ProtocolVersionInfo } from './types.js';

export {
  measureClockSkew,
  resolveClockSkewThreshold,
  describeClockSkew,
  DEFAULT_CLOCK_SKEW_THRESHOLD_SECONDS,
} from './clock-skew.js';
export type { ClockSkew } from './clock-skew.js';

export { compareRetention, describeRetentionGap } from './retention.js';
export type { RetentionComparison, RetentionSnapshot } from './retention.js';

export { FileCursorStore, MemoryCursorStore, chunkCursorKey } from './cursor.js';
export type { CursorStore, CursorState } from './cursor.js';

export { NETWORKS, resolveNetwork, isNetworkName } from './networks.js';
export type { NetworkConfig, NetworkName } from './networks.js';

export {
  CONTRACT_ID_PATTERN,
  CONTRACT_ID_HINT,
  isContractId,
  assertContractIds,
  InvalidContractIdError,
  ContractFileParseError,
  loadContractIdsFromFile,
} from './contract-id.js';

export {
  withRetry,
  backoffDelay,
  sleep,
  retryAfterMs,
  MAX_RETRY_AFTER_MS,
  RetryExhaustedError,
  classifyRpcError,
} from './retry.js';
export type { RetryOptions, RpcErrorKind, RpcErrorClass } from './retry.js';

export { IngestMetrics } from './metrics.js';
export { startMetricsServer, closeMetricsServer, parseMetricsPort } from './metrics-server.js';
export { PageRetry, DEFAULT_PAGE_RETRIES } from './page-retry.js';
export type { PageHandler, PageRetryOptions } from './page-retry.js';
export {
  TransactionSourceResolver,
  rpcTransactionFetcher,
  sourceAccountOf,
  DEFAULT_TX_SOURCE_CACHE_SIZE,
  DEFAULT_TX_SOURCE_CONCURRENCY,
} from './tx-source.js';
export type {
  RawTransactionResponse,
  RpcTransactionFetcherOptions,
  TransactionFetcher,
  TransactionSourceInfo,
  TransactionSourceResolverOptions,
} from './tx-source.js';
export { StartDateError, findStartLedger, parseStartDate, rpcLedgerCloseTimes } from './start-date.js';
export type { LedgerCloseTime, LedgerCloseTimes, RpcLedgerCloseTimesOptions, StartLedger } from './start-date.js';

export { FailoverRpcClient } from './rpc-pool.js';
export type { RpcPoolOptions } from './rpc-pool.js';
export { StellarArchiveSource } from './archive.js';
export type { ArchiveSourceOptions, ArchiveRange } from './archive.js';
export { AdaptivePageSize, assertBounds } from './page-size.js';
export type { PageSizeBounds, AdaptivePageSizeOptions } from './page-size.js';
export { diffLedgerWindow, describeReorg, isEmptyDiff, DEFAULT_REORG_DEPTH } from './reorg.js';
export type { ReorgDiff, ReorgStore, StoredEventRef } from './reorg.js';
export { encodeTopicSegment, parseTopicFilters, TopicFlagError, TOPIC_PREFIXES, MAX_TOPIC_FILTERS, MAX_TOPIC_SEGMENTS, parseEventType, resolveEventType, parseEndLedger, validateEndLedgerRange } from './topics.js';
export { RecordedRpcClient } from './recorded-client.js';
export { RpcRecorder } from './recorder.js';
export type { RecordingFixture, RecordedExchange, RecorderOptions } from './recorder.js';
export { TokenBucket, parseMaxRequestsPerSecond } from './rate-limit.js';
export type { RateLimiter, TokenBucketOptions } from './rate-limit.js';
export { logRpcPages } from './request-log.js';
export { endpointLabel } from './rpc-client.js';
export { parseLogLevel } from './request-log.js';
export type { LogLevel } from './request-log.js';
export { MAX_CONTRACT_LABELS } from './metrics.js';

export {
  parseShard,
  assignShard,
  filterStreamsForShard,
  streamHash,
  InvalidShardError,
} from './shard.js';
export type { Shard } from './shard.js';
export { diffContracts, describeContractDiff, reloadContracts } from './contract-reload.js';
export type { ContractDiff, ContractReloadResult, ContractStream } from './contract-reload.js';
