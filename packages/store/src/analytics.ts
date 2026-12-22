/**
 * Shared, backend-independent helpers for the typed-field sort (#398),
 * distinct typed values (#399), the daily rollup (#400) and the per-batch
 * checksum (#395). The SQL lives in each store; this module only holds what
 * both must agree on byte for byte.
 */
import { createHash } from 'node:crypto';
import type { EventQuery, LensEvent } from './types.js';

// ---------------------------------------------------------------------------
// #399 distinct values of a typed field
// ---------------------------------------------------------------------------

export interface TypedFieldValuesQuery {
  contractId: string;
  /** The event name, matched against the first topic (e.g. `transfer`). */
  eventName: string;
  /** Typed field name, e.g. `to`. */
  field: string;
  /** 1..MAX_TYPED_FIELD_VALUES_LIMIT. Defaults to DEFAULT_TYPED_FIELD_VALUES_LIMIT. */
  limit?: number | undefined;
  /** `nextCursor` from the previous page. */
  cursor?: string | undefined;
}

export interface TypedFieldValueCount {
  value: string;
  count: number;
}

export interface TypedFieldValuesPage {
  values: TypedFieldValueCount[];
  nextCursor: string | null;
}

export const DEFAULT_TYPED_FIELD_VALUES_LIMIT = 20;
export const MAX_TYPED_FIELD_VALUES_LIMIT = 100;

export function typedFieldValuesLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_TYPED_FIELD_VALUES_LIMIT;
  return Math.min(MAX_TYPED_FIELD_VALUES_LIMIT, Math.max(1, Math.trunc(limit)));
}

export function validateTypedFieldValuesQuery(query: TypedFieldValuesQuery): void {
  for (const key of ['contractId', 'eventName', 'field'] as const) {
    if (typeof query[key] !== 'string' || query[key] === '') throw new RangeError(`${key} is required`);
  }
}

/** Values are ordered by count DESC, value ASC, so the cursor is the last (count, value). */
export function encodeValuesCursor(count: number, value: string): string {
  return `v.${Buffer.from(JSON.stringify([count, value])).toString('base64url')}`;
}

export function decodeValuesCursor(cursor: string): { count: number; value: string } {
  const parsed = parseCursor(cursor, 'v.');
  if (!Array.isArray(parsed) || !Number.isInteger(parsed[0]) || typeof parsed[1] !== 'string') {
    throw new RangeError('invalid typed values cursor');
  }
  return { count: parsed[0] as number, value: parsed[1] };
}

// ---------------------------------------------------------------------------
// #398 sort by a typed field
// ---------------------------------------------------------------------------

export function typedSortIsNumeric(query: EventQuery): boolean {
  return (query.sortTypedAs ?? 'numeric') === 'numeric';
}

export function validateTypedSort(query: EventQuery): void {
  if (query.sortTypedField === undefined) {
    if (query.sortTypedAs !== undefined) throw new RangeError('sortTypedAs needs sortTypedField');
    return;
  }
  if (query.sortTypedField === '') throw new RangeError('sortTypedField must not be empty');
  if (query.sortTypedAs !== undefined && query.sortTypedAs !== 'numeric' && query.sortTypedAs !== 'text') {
    throw new RangeError("sortTypedAs must be 'numeric' or 'text'");
  }
  if (query.direction === 'backward') {
    throw new RangeError("direction 'backward' is not supported with sortTypedField; page forward with nextCursor");
  }
}

/** The cursor of a typed-sorted page: the last row's typed value and event id. */
export function encodeTypedSortCursor(value: string, id: string): string {
  return `t.${Buffer.from(JSON.stringify([value, id])).toString('base64url')}`;
}

export function decodeTypedSortCursor(cursor: string, numeric: boolean): { value: string; id: string } {
  const parsed = parseCursor(cursor, 't.');
  if (!Array.isArray(parsed) || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string') {
    throw new RangeError('invalid typed sort cursor');
  }
  if (numeric && !/^-?(?:0|[1-9]\d*)$/.test(parsed[0])) throw new RangeError('invalid typed sort cursor');
  return { value: parsed[0], id: parsed[1] };
}

function parseCursor(cursor: string, prefix: string): unknown {
  if (!cursor.startsWith(prefix)) throw new RangeError('invalid cursor');
  try {
    return JSON.parse(Buffer.from(cursor.slice(prefix.length), 'base64url').toString('utf8'));
  } catch {
    throw new RangeError('invalid cursor');
  }
}

// ---------------------------------------------------------------------------
// #400 daily rollup
// ---------------------------------------------------------------------------

export const ROLLUP_DAY_SECONDS = 86400;

/** One row of the (contract, topic, day) rollup. `topic` is '' for an event with no first topic. */
export interface DailyRollupRow {
  contractId: string;
  topic: string;
  /** Days since the epoch (UTC); the bucket starts at `day * 86400`. */
  day: number;
  count: number;
  firstLedger: number;
  lastLedger: number;
}

/** Query keys that only shape a page and never change which events count. */
const PAGING_KEYS = new Set(['limit', 'cursor', 'order', 'direction', 'skipTotal']);

/**
 * Whether a day-bucketed count for `query` can be answered from the rollup:
 * only a contract filter and/or an untyped first-topic filter are allowed.
 * Returns the filter to apply, or null to fall back to counting raw rows.
 */
export function rollupFilter(query: EventQuery): { contractIds: string[] | null; topic: string | null } | null {
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || PAGING_KEYS.has(key)) continue;
    if (key !== 'contractId' && key !== 'contractIds' && key !== 'topics') return null;
  }
  if (query.contractId !== undefined && query.contractIds !== undefined) return null;
  let topic: string | null = null;
  if (query.topics !== undefined) {
    if (query.topics.length > 1) return null;
    const first = query.topics[0];
    if (typeof first === 'string' && first !== '') topic = first;
    else if (first !== undefined && first !== null) return null;
  }
  const contractIds =
    query.contractId !== undefined ? [query.contractId] : query.contractIds !== undefined ? query.contractIds : null;
  return { contractIds, topic };
}

// ---------------------------------------------------------------------------
// #395 per-batch checksum
// ---------------------------------------------------------------------------

/**
 * SHA-256 over the raw XDR of every event a batch actually inserted, in event
 * id order: `id \n topicsXdr-json \n valueXdr \n` per event. Only the raw XDR
 * is covered because it is the source of truth; every decoded column can be
 * recomputed from it (`lens verify --repair`), while a changed XDR cannot.
 */
export function batchChecksum(events: Pick<LensEvent, 'id' | 'topicsXdr' | 'valueXdr'>[]): string {
  const hash = createHash('sha256');
  const sorted = [...events].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const e of sorted) {
    hash.update(e.id);
    hash.update('\n');
    hash.update(JSON.stringify(e.topicsXdr));
    hash.update('\n');
    hash.update(e.valueXdr);
    hash.update('\n');
  }
  return hash.digest('hex');
}

export type IntegrityKind = 'event' | 'contract_summary' | 'batch';

export interface IntegrityProblem {
  kind: IntegrityKind;
  id: string;
  problems: string[];
}
