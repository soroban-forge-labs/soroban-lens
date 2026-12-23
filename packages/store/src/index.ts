/**
 * Module 2 — Decoding & Storage.
 *
 * Public surface: the `EventStore` trait, its SQLite implementation, the XDR
 * decoder, and the record types the rest of the system reads.
 */
export type {
  JsonValue,
  RawEventInput,
  DecodedValue,
  TypedScVal,
  LensEvent,
  EventQuery,
  EventPage,
  AddressContractSummary,
  ContractPage,
  ContractSummary,
  TimeBucket,
  TimeBucketCount,
  StreamState,
  IngestGapRecord,
  StoreStats,
  StoreStatsOptions,
  ContractStorageStats,
  ContractSpecRecord,
  ContractSpecVersion,
  TypedEvent,
  TypedField,
  ListTopicsOptions,
  TransactionRecord,
  AggregateOp,
  AggregateBucket,
  AggregateResult,
  SavedQuery,
} from './types.js';

export type {
  EventStore,
  PruneFilter,
  PruneToSizeResult,
  PruneOptions,
  VacuumResult,
  ResolvedPruneFilter,
  TopicPosition,
} from './store.js';
export {
  resolvePruneFilter,
  streamEventsViaPaging,
  PER_CONTRACT_STATS_LIMIT,
  PER_CONTRACT_STATS_TTL_MS,
  MAX_QUERY_LIMIT,
  MAX_QUERY_CONTRACT_IDS,
  DEFAULT_MAX_QUERY_LIMIT,
  MAX_CONTRACT_IDS,
  DEFAULT_QUERY_LIMIT,
  resolveMaxQueryLimit,
  normaliseLimit,
} from './store.js';

export { SqliteEventStore, INDEXED_TOPIC_DEPTH } from './sqlite-store.js';
export type { SqliteStoreOptions } from './sqlite-store.js';

export { MemoryEventStore } from './memory-store.js';

export { PooledSqliteEventStore } from './pooled-store.js';
export type { PooledStoreOptions } from './pooled-store.js';

export { PostgresEventStore } from './postgres-store.js';
export type { PostgresStoreOptions, PgPool, PgClient, PgQueryable, PgQueryResult } from './postgres-store.js';
export { POSTGRES_MIGRATIONS } from './postgres-schema.js';
export type { PostgresMigration } from './postgres-schema.js';
export { assertTransactionSources } from './transaction-sources.js';
export type { TransactionSource } from './transaction-sources.js';

export {
  decodeEvent,
  decodeScVal,
  decodeScValTyped,
  toJsonSafe,
  scValTypeName,
  topicKey,
  topicType,
  extractAddresses,
  parseMuxedAddress,
  shortDecodeError,
  DECODE_ERROR_MAX_LENGTH,
  decodeEvents,
  decodeEventsPooled,
  DecodePool,
} from './decode.js';
export type { DecodePoolOptions } from './decode.js';
export {
  ContractTypedDecoder,
  ContractSpecTimeline,
  executableUpdateWasmHash,
  SpecCache,
  STELLAR_ASSET_SPEC_ENTRIES,
  specEntriesFromWasm,
  typeName,
} from './spec.js';
export {
  compressXdrColumn,
  decompressXdrColumn,
  encodeXdrColumn,
  storedByteLength,
  compressionRatioOf,
} from './xdr-compression.js';
export {
  batchChecksum,
  DEFAULT_TYPED_FIELD_VALUES_LIMIT,
  MAX_TYPED_FIELD_VALUES_LIMIT,
} from './analytics.js';
export type {
  DailyRollupRow,
  IntegrityKind,
  IntegrityProblem,
  TypedFieldValueCount,
  TypedFieldValuesPage,
  TypedFieldValuesQuery,
} from './analytics.js';
export { runEventStoreSuite } from './testing.js';
export { copyStore, digestStore, DEFAULT_COPY_BATCH_SIZE, COPY_CHECKPOINT_PREFIX } from './copy.js';
export { archiveAndPrune, importArchive, listArchiveFiles, archiveFileFor } from './archive.js';
export type { ArchiveResult, ArchiveOptions } from './archive.js';
export { exportParquet, ParquetWriter, PARQUET_EVENT_COLUMNS, typedColumnName } from './parquet.js';
export type { ParquetColumn, ParquetColumnKind, ParquetValue, ParquetExportOptions } from './parquet.js';
export type { CopyStoreOptions, CopyStoreResult, StoreDigest } from './copy.js';
export {
  encodeSortableDecimal,
  decodeSortableDecimal,
  MIN_TYPED_RANGE_INTEGER,
  MAX_TYPED_RANGE_INTEGER,
} from './typed-fields.js';
export type { EventStoreSuiteOptions } from './testing.js';

export { MIGRATIONS, LATEST_SCHEMA_VERSION } from './schema.js';
export {
  SqliteApiKeyStore,
  apiKeyPrefix,
  generateApiKey,
  hashApiKey,
  verifyApiKeyHash,
  API_KEY_PREFIX_LENGTH,
} from './api-keys.js';
export type { ApiKeyRecord, StoredApiKey, CreatedApiKey, ImportedApiKey, ApiKeyStoreScope } from './api-keys.js';
export { SqliteAdminAuditLog, MemoryAdminAuditLog, MAX_AUDIT_PAGE } from './audit-log.js';
export type { AdminAuditLog, AdminAuditEntry, AdminAuditInput, AdminAuditQuery, AdminAuditPage } from './audit-log.js';
export { createLogger, formatRecord, resolveLogFormat } from './logger.js';
export type { Logger, LogLevel, LogRecord, LogFields, LogFormat, LoggerOptions } from './logger.js';
export type { Migration } from './schema.js';

export { decodeContractCursor, encodeContractCursor } from './contract-cursor.js';

export { decodeTransactionUsage, EMPTY_TRANSACTION_USAGE } from './transaction-decode.js';
export type { TransactionUsage } from './transaction-decode.js';
