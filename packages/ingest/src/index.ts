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

export { LensRpcClient, buildFilters, compareRawEvents, MAX_PAGE_SIZE, MAX_CONTRACT_IDS_PER_FILTER } from './rpc-client.js';
export type { RpcClientOptions, GetEventsArgs, GetEventsChunkedArgs, ChunkedEventBatch } from './rpc-client.js';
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
  EventPoller,
  NetworkPassphraseMismatchError,
  defaultCursorKey,
  contractCursorKey,
  ingestionLag,
  APPROX_LEDGER_SECONDS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_MAX_POLL_INTERVAL_MS,
} from './poller.js';
export type { PollerDeps, PollerProgress } from './poller.js';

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
