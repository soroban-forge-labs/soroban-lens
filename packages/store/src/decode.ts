import {
  xdr,
  scValToNative,
  Address,
  decodeAddressToMuxedAccount,
  extractBaseAddress,
} from '@stellar/stellar-sdk';
import type { DecodedValue, JsonValue, LensEvent, RawEventInput, TypedScVal } from './types.js';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

/**
 * Turn a base64 XDR `ScVal` into a JSON-safe `{ type, value }` pair.
 *
 * Two details in `@stellar/stellar-sdk` v17 drive this implementation:
 *
 * 1. `xdr.ScVal.fromXDR()` returns a *concrete* arm class (`ScValSymbol`,
 *    `ScValI128`, …) rather than a union wrapper. There is no `.switch()` to
 *    read the arm from, so the arm name comes from the constructor.
 * 2. `scValToNative()` returns real JS values — `BigInt` for the 64/128/256-bit
 *    integer arms and `Uint8Array` for `bytes`. Neither survives
 *    `JSON.stringify` usefully (`BigInt` throws, `Uint8Array` becomes
 *    `{"0":46,"1":170,...}`), so both are normalised here.
 */
/**
 * Bounded memo of recent `decodeScVal` results, keyed by the raw base64
 * input (#411).
 *
 * A batch of events routinely repeats the exact same ScVal many times over —
 * the `transfer` topic symbol, a fixed decimals value, a recurring contract
 * address — and re-walking the same XDR tree into the same JSON for each
 * occurrence is wasted work. Capped rather than unbounded: an indexer runs
 * for the life of the process, and an unbounded cache keyed by arbitrary
 * incoming XDR is a slow memory leak waiting for a batch with no repeats.
 * Simple insertion-order eviction (delete-then-reinsert on hit) keeps it an
 * LRU without a second data structure.
 */
const DECODE_CACHE_LIMIT = 2000;
const decodeCache = new Map<string, DecodedValue>();

function cachedDecode(base64: string, decode: () => DecodedValue): DecodedValue {
  const hit = decodeCache.get(base64);
  if (hit !== undefined) {
    // Refresh recency so a hot value survives eviction over a cold one.
    decodeCache.delete(base64);
    decodeCache.set(base64, hit);
    return hit;
  }
  const value = decode();
  decodeCache.set(base64, value);
  if (decodeCache.size > DECODE_CACHE_LIMIT) {
    const oldest = decodeCache.keys().next().value;
    if (oldest !== undefined) decodeCache.delete(oldest);
  }
  return value;
}

/**
 * Marker stored in `topics_json`/`value_json` in place of the real decoded
 * form, for a row whose decode was dropped to save space (#413/#188). Both
 * columns are otherwise always an array or object, so this scalar string can
 * never collide with a real decoded shape.
 */
export const COLD_MARKER = '__lens_cold__';

export function decodeScVal(base64: string): DecodedValue {
  return cachedDecode(base64, () => {
    let scv: xdr.ScVal;
    try {
      scv = xdr.ScVal.fromXDR(base64, 'base64');
    } catch (error) {
      throw new XdrDecodeError(`invalid ScVal XDR: ${message(error)}`, { cause: error });
    }
    try {
      return { type: scValTypeName(scv), value: scValToJson(scv) };
    } catch (error) {
      throw new XdrDecodeError(`failed to decode ScVal: ${message(error)}`, { cause: error });
    }
  });
}

/**
 * Decode a base64 XDR `ScVal` keeping the ScVal type of every nested value
 * (#463). `decodeScVal` reports the type of the root only, so a symbol inside a
 * vec and a string inside a vec both come out as plain JSON strings; this tree
 * does not lose that. Scalars render exactly as `decodeScVal` renders them.
 */
/**
 * Typed error raised for any malformed or undecodable XDR input (#374).
 *
 * Callers that want to distinguish "the node sent garbage" from an internal
 * bug can catch this; `decodeEvent` catches everything and records it in
 * `decodeError` so a bad event never stalls the indexer.
 */
export class XdrDecodeError extends Error {
  override readonly name = 'XdrDecodeError';
  constructor(msg: string, options?: { cause?: unknown }) {
    super(msg, options);
  }
}

export function decodeScValTyped(base64: string): TypedScVal {
  return scValToTyped(xdr.ScVal.fromXDR(base64, 'base64'));
}

function scValToTyped(scv: unknown): TypedScVal {
  const type = scValTypeName(scv);
  if (type === 'vec') {
    const elements = ((scv as xdr.ScValVec).value as unknown[] | null | undefined) ?? [];
    return { type, value: elements.map(scValToTyped) };
  }
  if (type === 'map') {
    const entries = ((scv as xdr.ScValMap).value as xdr.ScMapEntry[] | null | undefined) ?? [];
    return { type, value: entries.map((entry) => ({ key: scValToTyped(entry.key), value: scValToTyped(entry.val) })) };
  }
  return { type, value: scValToJson(scv) };
}

/**
 * Map key arms that survive JS property-key coercion without colliding: each
 * one renders to a string that identifies the key uniquely within its type.
 * A map keyed only by these keeps the plain-object shape every caller expects.
 */
const SCALAR_KEY_TYPES = new Set([
  'symbol',
  'string',
  'address',
  'bool',
  'u32',
  'i32',
  'u64',
  'i64',
  'u128',
  'i128',
  'u256',
  'i256',
  'timepoint',
  'duration',
]);

/**
 * `toJsonSafe(scValToNative(scv))`, except for maps whose keys are not scalars
 * (#149).
 *
 * scValToNative builds a map as a plain object, so every key goes through
 * property-key coercion: a `bytes` key becomes a comma-joined byte list, a
 * `vec` key its joined elements, a `map` key `[object Object]`. Two distinct
 * keys can coerce to the same string and one value silently replaces the
 * other. Such a map is rendered as an ordered array of `{ key, value }` pairs
 * instead, each key decoded the normal way; so is a scalar-keyed map whose
 * keys still collide once coerced. The walk happens on the raw ScVal
 * because by the time scValToNative returns, the collision has already
 * happened.
 */
function scValToJson(scv: unknown): JsonValue {
  const type = scValTypeName(scv);
  if (type === 'vec') {
    const elements = ((scv as xdr.ScValVec).value as unknown[] | null | undefined) ?? [];
    return elements.map(scValToJson);
  }
  if (type === 'map') {
    const entries = ((scv as xdr.ScValMap).value as xdr.ScMapEntry[] | null | undefined) ?? [];
    if (entries.every((entry) => SCALAR_KEY_TYPES.has(scValTypeName(entry.key)))) {
      const keys = entries.map((entry) => String(toJsonSafe(scValToNative(entry.key))));
      // Scalar keys can still collide across types (the u32 5 and the string
      // "5"); scValToNative refuses such a map, so it gets pairs as well.
      if (new Set(keys).size === keys.length) {
        // Built the way scValToNative + toJsonSafe built it before, so the
        // output for a scalar-keyed map is unchanged: same coerced keys and
        // the same engine key order.
        const out: Record<string, JsonValue> = {};
        entries.forEach((entry, i) => {
          out[keys[i]!] = scValToJson(entry.val);
        });
        return out;
      }
    }
    return entries.map((entry) => ({ key: scValToJson(entry.key), value: scValToJson(entry.val) }));
  }
  return toJsonSafe(scValToNative(scv as xdr.ScVal));
}

/** `ScValSymbol` -> `symbol`, `ScValI128` -> `i128`, `ScValLedgerKeyNonce` -> `ledgerKeyNonce`. */
export function scValTypeName(scv: unknown): string {
  const name = (scv as { constructor?: { name?: string } })?.constructor?.name ?? '';
  // Anything that is not an ScVal arm is reported as "unknown" rather than as
  // its own class name, so a decoder bug can never masquerade as a real type.
  if (!name.startsWith('ScVal')) return 'unknown';
  const arm = name.slice(5);
  if (arm === '') return 'unknown';
  // Leading acronym-ish runs stay lower-cased as a unit: "U32" -> "u32".
  return arm[0]!.toLowerCase() + arm.slice(1);
}

/**
 * Recursively convert a `scValToNative` result into something `JSON.stringify`
 * round-trips without loss.
 *
 * - `BigInt` -> decimal string. i128/u128 exceed `Number.MAX_SAFE_INTEGER`, so
 *   a number would silently lose precision on large token amounts.
 * - `Uint8Array` -> lower-case hex string, the convention Stellar tooling uses
 *   for hashes and raw blobs.
 */
export function toJsonSafe(input: unknown): JsonValue {
  if (input === null || input === undefined) return null;

  switch (typeof input) {
    case 'bigint':
      return input.toString();
    case 'string':
    case 'boolean':
      return input;
    case 'number':
      return Number.isFinite(input) ? input : String(input);
    case 'symbol':
      return input.description ?? 'symbol';
    case 'function':
      return null;
  }

  if (input instanceof Uint8Array) return Buffer.from(input).toString('hex');
  if (Array.isArray(input)) return input.map(toJsonSafe);

  if (input instanceof Map) {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of input) out[String(typeof k === 'bigint' ? k.toString() : k)] = toJsonSafe(v);
    return out;
  }

  const out: Record<string, JsonValue> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) out[k] = toJsonSafe(v);
  return out;
}

/**
 * Longest decode error stored with a row (#388). Long enough for every
 * position's message; short enough that a contract emitting garbage cannot
 * bloat the database or an API response through this one column.
 */
export const DECODE_ERROR_MAX_LENGTH = 500;

/** Trim a decode error to DECODE_ERROR_MAX_LENGTH characters, marking the cut. */
export function shortDecodeError(message: string): string {
  return message.length <= DECODE_ERROR_MAX_LENGTH ? message : `${message.slice(0, DECODE_ERROR_MAX_LENGTH - 1)}…`;
}

/**
 * Decode a raw RPC event into a storable record.
 *
 * Never throws on bad XDR. A contract can emit anything, and one undecodable
 * event must not stall the indexer or lose the surrounding batch — the raw
 * bytes are stored with `decodeError` set so the row stays re-decodable later.
 */
export function decodeEvent(raw: RawEventInput, now = new Date()): LensEvent {
  const errors: string[] = [];

  const rawTopics = Array.isArray(raw.topic) ? raw.topic : [];
  if (!Array.isArray(raw.topic)) errors.push('topic: not an array');

  const topics = rawTopics.map((t, i) => {
    try {
      return decodeScVal(t);
    } catch (error) {
      errors.push(`topic[${i}]: ${message(error)}`);
      return { type: 'undecodable', value: t } satisfies DecodedValue;
    }
  });

  let value: DecodedValue;
  try {
    value = decodeScVal(raw.value);
  } catch (error) {
    errors.push(`value: ${message(error)}`);
    value = { type: 'undecodable', value: raw.value };
  }

  return {
    id: raw.id,
    contractId: raw.contractId,
    type: raw.type,
    ledger: raw.ledger,
    ledgerClosedAt: raw.ledgerClosedAt,
    txHash: raw.txHash,
    transactionIndex: raw.transactionIndex,
    operationIndex: raw.operationIndex,
    inSuccessfulContractCall: raw.inSuccessfulContractCall,
    topics,
    topicsXdr: [...rawTopics],
    value,
    valueXdr: raw.value,
    decodeError: errors.length > 0 ? shortDecodeError(errors.join('; ')) : undefined,
    indexedAt: now.toISOString(),
  };
}

/**
 * Flatten a decoded topic to the scalar text used for indexed filtering.
 *
 * Only scalars are indexable; a topic that is itself a map or vec has no
 * sensible single-column representation and returns null, so it simply will not
 * match a topic filter. That is the honest behaviour — better than stringifying
 * it into something a user cannot predict or type.
 */
export function topicKey(topic: DecodedValue | undefined): string | null {
  if (!topic) return null;
  const v = topic.value;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
}

/**
 * The ScVal type stored alongside `topicKey` (#146), so a filter can tell the
 * symbol `transfer` from the string `"transfer"`, or the u32 `5` from the
 * string `"5"`. Null exactly where `topicKey` is null: a topic with no
 * indexable value has no indexable type either.
 */
export function topicType(topic: DecodedValue | undefined): string | null {
  return topicKey(topic) === null ? null : topic!.type;
}

/**
 * Every address anywhere inside a decoded ScVal, for #23's side-table index.
 *
 * scValToNative() collapses the whole tree into plain natives — a nested
 * address inside a vec or a map comes out as a bare string, indistinguishable
 * from any other string in the same position. That is fine for display, and
 * useless for finding addresses: by the time a value is JSON, the type tag
 * that said "this string is an address" is already gone. This walks the raw
 * ScVal tree instead, before that information is lost, using the same
 * constructor-name dispatch decodeScVal() uses for the same reason.
 *
 * Never throws: malformed XDR degrades to an empty list rather than breaking
 * the insert it would otherwise be part of. decodeEvent() already carries the
 * real error via decodeError; this is a secondary extraction, not the
 * authoritative decode.
 */
export function extractAddresses(base64: string): string[] {
  const found = new Set<string>();
  try {
    walkForAddresses(xdr.ScVal.fromXDR(base64, 'base64'), found);
  } catch {
    // decodeEvent's try/catch around decodeScVal is what reports this
    // properly; here it is simply nothing to extract.
  }
  return [...found];
}

/**
 * Decode a raw RPC event, never throwing for any input shape (#374).
 *
 * `decodeEvent` already isolates per-topic and value failures, but a hostile
 * payload can also break the surrounding bookkeeping (e.g. a non-array
 * `topic`). This wrapper guarantees the contract: either a fully decoded
 * record, or a record whose `decodeError` explains what went wrong.
 */
export function decodeEventSafe(raw: RawEventInput, now = new Date()): LensEvent {
  try {
    return decodeEvent(raw, now);
  } catch (error) {
    return {
      id: raw?.id,
      contractId: raw?.contractId,
      type: raw?.type,
      ledger: raw?.ledger,
      ledgerClosedAt: raw?.ledgerClosedAt,
      txHash: raw?.txHash,
      transactionIndex: raw?.transactionIndex,
      operationIndex: raw?.operationIndex,
      inSuccessfulContractCall: raw?.inSuccessfulContractCall,
      topics: [],
      topicsXdr: Array.isArray(raw?.topic) ? [...raw.topic] : [],
      value: { type: 'undecodable', value: raw?.value ?? '' },
      valueXdr: raw?.value ?? '',
      decodeError: `event: ${message(error)}`,
      indexedAt: now.toISOString(),
    };
  }
}

export function parseMuxedAddress(address: string): { baseAddress: string; muxedId: string } | null {
  if (!address.startsWith('M')) return null;
  const muxed = decodeAddressToMuxedAccount(address);
  if (muxed.type !== 'keyTypeMuxedEd25519') throw new Error(`invalid muxed account address "${address}"`);
  return { baseAddress: extractBaseAddress(address), muxedId: muxed.med25519.id.toString() };
}

export function transferToMuxedId(event: LensEvent): string | null {
  if (
    event.topics[0]?.type !== 'symbol' ||
    event.topics[0].value !== 'transfer' ||
    event.topics[2]?.type !== 'address' ||
    event.value.type !== 'map'
  ) {
    return null;
  }
  let value: xdr.ScVal;
  try {
    value = xdr.ScVal.fromXDR(event.valueXdr, 'base64');
  } catch {
    return null;
  }
  if (scValTypeName(value) !== 'map') return null;
  const entries = (value as xdr.ScValMap).value ?? [];
  for (const entry of entries) {
    try {
      if (scValTypeName(entry.key) !== 'symbol' || scValToNative(entry.key) !== 'to_muxed_id') continue;
      if (scValTypeName(entry.val) !== 'u64') return null;
      const id = scValToNative(entry.val);
      return typeof id === 'bigint' ? id.toString() : null;
    } catch {
      return null;
    }
  }
  return null;
}

function walkForAddresses(scv: unknown, out: Set<string>): void {
  const name = (scv as { constructor?: { name?: string } })?.constructor?.name;
  if (name === 'ScValAddress') {
    try {
      out.add(Address.fromScVal(scv as xdr.ScVal).toString());
    } catch {
      // A malformed address arm must not abort the whole walk (#374).
    }
    return;
  }
  if (name === 'ScValVec') {
    const elements = ((scv as xdr.ScValVec).value as unknown[] | null | undefined) ?? [];
    for (const element of elements) walkForAddresses(element, out);
    return;
  }
  if (name === 'ScValMap') {
    const entries = ((scv as xdr.ScValMap).value as xdr.ScMapEntry[] | null | undefined) ?? [];
    for (const entry of entries) {
      walkForAddresses(entry.key, out);
      walkForAddresses(entry.val, out);
    }
  }
  // Every other arm is a scalar or a fixed shape with no address inside it.
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Fuzz harness for the XDR decode path (#374).
 *
 * Feeds mutated base64 XDR through `decodeScVal` / `decodeEventSafe` and
 * asserts the invariant: every input either decodes to a JSON-safe value or
 * fails with a handled, typed error — never an uncaught exception.
 *
 * Exported so the test suite can drive it with fast-check using a fixed seed
 * and a short budget.
 */
export function fuzzDecodeScVal(input: string): { ok: true; value: DecodedValue } | { ok: false; error: string } {
  try {
    const value = decodeScVal(input);
    // Must be JSON-serialisable without throwing (BigInt / Uint8Array leaks).
    JSON.stringify(value);
    return { ok: true, value };
  } catch (error) {
    if (error instanceof XdrDecodeError) return { ok: false, error: error.message };
    // Any other error escaping the decode path is a bug the fuzz test must catch.
    throw error;
  }
}

/**
 * Decode a batch of raw events on the current thread, preserving input order.
 * This is the single-threaded path and the unit of work handed to each worker.
 */
export function decodeEvents(rawEvents: RawEventInput[], now = new Date()): LensEvent[] {
  return rawEvents.map((raw) => decodeEvent(raw, now));
}

export interface DecodePoolOptions {
  /** Number of worker threads. 0 or 1 disables the pool (single-threaded). */
  size?: number;
  /** Events per worker task. Larger batches amortise message-passing cost. */
  batchSize?: number;
}

interface WorkerRequest {
  id: number;
  events: RawEventInput[];
  nowIso: string;
}

interface WorkerResponse {
  id: number;
  events?: LensEvent[];
  error?: string;
}

interface PendingTask {
  resolve: (events: LensEvent[]) => void;
  reject: (error: Error) => void;
}

const WORKER_SOURCE = `
const { parentPort } = require('node:worker_threads');
const { decodeEvents } = require(${JSON.stringify(fileURLToPath(new URL('./decode.js', import.meta.url)))});
parentPort.on('message', (req) => {
  try {
    const events = decodeEvents(req.events, new Date(req.nowIso));
    parentPort.postMessage({ id: req.id, events });
  } catch (error) {
    parentPort.postMessage({ id: req.id, error: error && error.message ? error.message : String(error) });
  }
});
`;

/**
 * A small pool of worker threads that decode raw events off the main thread.
 *
 * Results are reassembled in the original input order regardless of which
 * worker finishes first. With `size` 0 or 1 the pool is bypassed entirely and
 * decoding happens inline, so callers can disable it without changing code.
 */
export class DecodePool {
  private readonly size: number;
  private readonly batchSize: number;
  private readonly workers: Worker[] = [];
  private readonly pending = new Map<number, PendingTask>();
  private nextId = 0;
  private nextWorker = 0;
  private closed = false;

  constructor(options: DecodePoolOptions = {}) {
    this.size = Math.max(0, Math.floor(options.size ?? 0));
    this.batchSize = Math.max(1, Math.floor(options.batchSize ?? 64));
    if (this.size > 1) {
      for (let i = 0; i < this.size; i++) this.spawn();
    }
  }

  /** True when work is actually dispatched to worker threads. */
  get pooled(): boolean {
    return this.size > 1;
  }

  private spawn(): void {
    const worker = new Worker(WORKER_SOURCE, { eval: true });
    worker.on('message', (msg: WorkerResponse) => {
      const task = this.pending.get(msg.id);
      if (!task) return;
      this.pending.delete(msg.id);
      if (msg.error !== undefined) task.reject(new Error(msg.error));
      else task.resolve(msg.events ?? []);
    });
    worker.on('error', (error) => {
      // Fail every task still queued on this worker; the pool stays usable for
      // later batches by respawning a replacement.
      for (const [id, task] of this.pending) {
        task.reject(error instanceof Error ? error : new Error(String(error)));
        this.pending.delete(id);
      }
      if (!this.closed) {
        const index = this.workers.indexOf(worker);
        if (index !== -1) this.workers.splice(index, 1);
        this.spawn();
      }
    });
    this.workers.push(worker);
  }

  private dispatch(events: RawEventInput[], nowIso: string): Promise<LensEvent[]> {
    const id = this.nextId++;
    const worker = this.workers[this.nextWorker % this.workers.length]!;
    this.nextWorker++;
    return new Promise<LensEvent[]>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const request: WorkerRequest = { id, events, nowIso };
      worker.postMessage(request);
    });
  }

  /**
   * Decode `rawEvents`, returning results in the same order as the input.
   * Falls back to inline decoding when the pool is disabled.
   */
  async decode(rawEvents: RawEventInput[], now = new Date()): Promise<LensEvent[]> {
    if (!this.pooled || rawEvents.length === 0) return decodeEvents(rawEvents, now);
    const nowIso = now.toISOString();
    const batches: RawEventInput[][] = [];
    for (let i = 0; i < rawEvents.length; i += this.batchSize) {
      batches.push(rawEvents.slice(i, i + this.batchSize));
    }
    const results = await Promise.all(batches.map((batch) => this.dispatch(batch, nowIso)));
    // Batches were sliced in input order, so concatenating them restores it.
    return results.flat();
  }

  /** Terminate all workers. Safe to call more than once. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const [, task] of this.pending) task.reject(new Error('DecodePool closed'));
    this.pending.clear();
    await Promise.all(this.workers.map((worker) => worker.terminate()));
    this.workers.length = 0;
  }
}

/**
 * Convenience wrapper: decode `rawEvents` using a pool of `size` workers.
 * With `size` 0 or 1 this is equivalent to `decodeEvents`.
 */
export async function decodeEventsPooled(
  rawEvents: RawEventInput[],
  options: DecodePoolOptions & { now?: Date } = {},
): Promise<LensEvent[]> {
  const pool = new DecodePool(options);
  try {
    return await pool.decode(rawEvents, options.now ?? new Date());
  } finally {
    await pool.close();
  }
}
