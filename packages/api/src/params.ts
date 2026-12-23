import { MAX_QUERY_LIMIT, MAX_CONTRACT_IDS, parseMuxedAddress } from '@soroban-lens/store';
import type { EventQuery, TimeBucket, AggregateOp } from '@soroban-lens/store';
import { ApiError } from './errors.js';
import type { ContractResolver } from './labels.js';

/** Contract ids are StrKey: 'C' followed by 55 base32 characters. */
const CONTRACT_ID = /^C[A-Z2-7]{55}$/;
/** Transaction hashes are 32 bytes, hex encoded. */
const TX_HASH = /^[0-9a-fA-F]{64}$/;
// StrKey: 'G'/'C' plus 55 characters, or muxed account 'M' plus 68.
const ADDRESS = /^(?:[GC][A-Z2-7]{55}|M[A-Z2-7]{68})$/;
/** Where event_addresses records an address: a topic position, or the value. */
const ADDRESS_POSITION = /^(topic(0|[1-9][0-9]{0,2})|value)$/;
/** A lower-cased ScVal arm name, as `DecodedValue.type` reports it. */
const SCVAL_TYPE = /^[a-z][A-Za-z0-9]{0,31}$/;
const TYPED_INTEGER = /^-?(?:0|[1-9]\d*)$/;
/** #397: range bounds cover the whole i128 and u128 range. */
const MIN_TYPED_INTEGER = -(1n << 127n);
const MAX_TYPED_INTEGER = (1n << 128n) - 1n;

export function assertAddress(value: string): string {
  if (!ADDRESS.test(value) || (value.startsWith('M') && !isValidMuxedAddress(value))) {
    throw ApiError.badRequest(
      `"${value}" is not an address. Expected a G/C StrKey with 56 characters or an M muxed-account StrKey with 69 characters.`,
      'address',
    );
  }
  return value;
}

function isValidMuxedAddress(value: string): boolean {
  try {
    return parseMuxedAddress(value) !== null;
  } catch {
    return false;
  }
}

export function assertTxHash(value: string): string {
  if (!TX_HASH.test(value)) {
    throw ApiError.badRequest('The transaction hash must be a 64-character hex string.', 'txHash');
  }
  return value;
}

export function assertContractId(value: string): string {
  if (!CONTRACT_ID.test(value)) {
    throw ApiError.badRequest(
      `"${value}" is not a contract id. Expected a StrKey starting with C, 56 characters long.`,
      'contractId',
    );
  }
  return value;
}

export function assertLedgerSequence(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw ApiError.badRequest(`"${value}" is not a ledger sequence. Expected a positive integer.`, 'sequence');
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw ApiError.badRequest(`"${value}" is not a ledger sequence. Expected a positive integer.`, 'sequence');
  }
  return n;
}


function intParam(params: URLSearchParams, name: string): number | undefined {
  const raw = params.get(name);
  if (raw === null || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    throw ApiError.badRequest(`"${name}" must be an integer, got "${raw}".`, name);
  }
  return value;
}

export function boolParam(params: URLSearchParams, name: string): boolean | undefined {
  const raw = params.get(name);
  if (raw === null || raw === '') return undefined;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw ApiError.badRequest(`"${name}" must be true or false, got "${raw}".`, name);
}

/**
 * Parse an ISO 8601 duration string (e.g. "PT1H", "PT30M", "P1D") into seconds.
 * Returns null if the string is not a valid duration.
 */
function parseIso8601Duration(value: string): number | null {
  // Match ISO 8601 duration: P[n]Y[n]M[n]DT[n]H[n]M[n]S
  const durationRegex = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;
  const match = value.match(durationRegex);
  if (!match) return null;

  const [, years = '0', months = '0', days = '0', hours = '0', minutes = '0', seconds = '0'] = match;

  // Convert to seconds using approximate values:
  // 1 year = 365 days, 1 month = 30 days (for simplicity)
  const daySeconds = 60 * 60 * 24;
  const yearSeconds = 365 * daySeconds;
  const monthSeconds = 30 * daySeconds;

  const totalSeconds =
    Number(years) * yearSeconds +
    Number(months) * monthSeconds +
    Number(days) * daySeconds +
    Number(hours) * 60 * 60 +
    Number(minutes) * 60 +
    Number(seconds);

  return totalSeconds;
}

/**
 * An ISO-8601 timestamp, or epoch seconds, or ISO 8601 duration, as epoch seconds.
 *
 * Both forms are accepted because both are natural: a UI has a Date, a shell
 * script has `date +%s`. A bare integer is unambiguous — no ISO-8601 timestamp
 * is all digits — so accepting it costs nothing.
 *
 * ISO 8601 durations (e.g. "PT1H", "P2D") are resolved against the server's
 * current time so the caller does not need to compute "one hour ago" themselves.
 */
function timeParam(params: URLSearchParams, name: string): number | undefined {
  const raw = params.get(name);
  if (raw === null || raw.trim() === '') return undefined;
  const value = raw.trim();

  // Try ISO 8601 duration first (e.g. "PT1H", "P2D")
  const durationSeconds = parseIso8601Duration(value);
  if (durationSeconds !== null) {
    // Resolve against server time: subtract duration from now
    return Math.floor((Date.now() / 1000) - durationSeconds);
  }

  if (/^-?\d+$/.test(value)) return Number(value);

  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw ApiError.badRequest(
      `"${name}" must be an ISO-8601 timestamp, epoch seconds, or duration (e.g. "PT1H"), got "${value}".`,
      name,
    );
  }
  // Floor, not round: an inclusive lower bound must not skip an event that
  // closed in the same second.
  return Math.floor(parsed / 1000);
}

/**
 * Translate query-string parameters into an `EventQuery`.
 *
 * Unparseable or out-of-range values are rejected rather than clamped silently.
 * A caller who asks for `limit=5000` has a wrong mental model of the API, and a
 * 400 teaches them faster than a quietly truncated page.
 */
export function parseLimit(params: URLSearchParams): number | undefined {
  const limit = intParam(params, 'limit');
  if (limit !== undefined && (limit < 1 || limit > MAX_QUERY_LIMIT)) {
    throw ApiError.badRequest(`"limit" must be between 1 and ${MAX_QUERY_LIMIT}, got ${limit}.`, 'limit');
  }
  return limit;
}

export function parseEventQuery(params: URLSearchParams, resolve: ContractResolver = (ref) => ref): EventQuery {
  const limit = parseLimit(params);

  const indexedAfterRaw = params.get('indexedAfter');
  let indexedAfter: string | undefined;
  if (indexedAfterRaw !== null && indexedAfterRaw !== '') {
    const t = Date.parse(indexedAfterRaw);
    if (Number.isNaN(t)) {
      throw ApiError.badRequest(`"indexedAfter" must be an ISO-8601 timestamp, got "${indexedAfterRaw}".`, 'indexedAfter');
    }
    indexedAfter = new Date(t).toISOString();
  }

  const order = params.get('order') ?? undefined;
  if (order !== undefined && order !== 'asc' && order !== 'desc') {
    throw ApiError.badRequest(`"order" must be "asc" or "desc", got "${order}".`, 'order');
  }

  const direction = params.get('direction') ?? undefined;
  if (direction !== undefined && direction !== 'forward' && direction !== 'backward') {
    throw ApiError.badRequest(`"direction" must be "forward" or "backward", got "${direction}".`, 'direction');
  }

  const fromLedger = intParam(params, 'fromLedger');
  const toLedger = intParam(params, 'toLedger');
  if (fromLedger !== undefined && toLedger !== undefined && (fromLedger as number) > (toLedger as number)) {
    throw ApiError.badRequest(
      `"fromLedger" (${fromLedger}) must not be greater than "toLedger" (${toLedger}).`,
      'fromLedger',
    );
  }

  // ISO-8601 in, epoch seconds out. Callers think in timestamps; the column is
  // an integer, and doing the conversion here keeps that an implementation
  // detail rather than something every client has to know.
  const fromTime = timeParam(params, 'fromTime');
  const toTime = timeParam(params, 'toTime');
  if (fromTime !== undefined && toTime !== undefined && (fromTime as number) > (toTime as number)) {
    throw ApiError.badRequest('"fromTime" must not be after "toTime".', 'fromTime');
  }

  const txHash = params.get('txHash') ?? undefined;
  if (txHash !== undefined && !TX_HASH.test(txHash)) {
    throw ApiError.badRequest('"txHash" must be a 64-character hex string.', 'txHash');
  }

  const address = params.get('address') ?? undefined;
  if (address !== undefined) assertAddress(address);

  const addressPosition = params.get('addressPosition') ?? undefined;
  if (addressPosition !== undefined) {
    if (!ADDRESS_POSITION.test(addressPosition)) {
      throw ApiError.badRequest(
        `"addressPosition" must be "topic0".."topicN" or "value", got "${addressPosition}".`,
        'addressPosition',
      );
    }
    // Without an address there is nothing for the position to narrow; saying
    // so beats silently returning every event.
    if (address === undefined) {
      throw ApiError.badRequest('"addressPosition" needs "address".', 'addressPosition');
    }
  }

  // No minimum-length rejection: a 1-2 character search is a valid request
  // that the trigram index simply cannot match anything with, which is
  // honest behaviour (an empty page), not an error.
  const search = params.get('search') ?? undefined;

  // Both are ledger-relative positions, so negatives are meaningless rather
  // than merely unusual — reject instead of returning a guaranteed empty page.
  const transactionIndex = intParam(params, 'transactionIndex');
  if (transactionIndex !== undefined && transactionIndex < 0) {
    throw ApiError.badRequest(
      `"transactionIndex" must not be negative, got ${transactionIndex}.`,
      'transactionIndex',
    );
  }
  const operationIndex = intParam(params, 'operationIndex');
  if (operationIndex !== undefined && operationIndex < 0) {
    throw ApiError.badRequest(
      `"operationIndex" must not be negative, got ${operationIndex}.`,
      'operationIndex',
    );
  }

  const typedField = params.get('typedField') ?? undefined;
  const typedValue = params.get('typedValue') ?? undefined;
  const typedGt = typedIntegerParam(params, 'typedGt');
  const typedGte = typedIntegerParam(params, 'typedGte');
  const typedLt = typedIntegerParam(params, 'typedLt');
  const typedLte = typedIntegerParam(params, 'typedLte');
  const hasTypedConstraint = [typedValue, typedGt, typedGte, typedLt, typedLte].some(
    (value) => value !== undefined,
  );
  if ((typedField === undefined) !== !hasTypedConstraint || typedField === '') {
    throw ApiError.badRequest(
      '"typedField" is required with at least one of "typedValue", "typedGt", "typedGte", "typedLt" or "typedLte".',
      'typedField',
    );
  }
  const contractIdRaw = params.get('contractId');
  const contractIdsRaw = params.get('contractIds');
  if (contractIdRaw && contractIdsRaw) {
    throw ApiError.badRequest('Use either "contractId" or "contractIds", not both.', 'contractIds');
  }
  const contractId = contractIdRaw ? assertContractId(resolve(contractIdRaw)) : undefined;
  const contractIds = parseContractIds(contractIdsRaw, resolve);

  const type = params.get('type') ?? undefined;
  if (type !== undefined && type !== 'contract' && type !== 'system') {
    throw ApiError.badRequest(`"type" must be "contract" or "system", got "${type}".`, 'type');
  }

  const { successfulOnly } = parseSuccessFilter(params);
  const topics = parseTopics(params);
  const topicTypes = parseTopicTypes(params);
  const cursor = params.get('cursor');

  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(order !== undefined ? { order: order as 'asc' | 'desc' } : {}),
    ...(direction !== undefined ? { direction: direction as 'forward' | 'backward' } : {}),
    ...(fromLedger !== undefined ? { fromLedger } : {}),
    ...(toLedger !== undefined ? { toLedger } : {}),
    ...(fromTime !== undefined ? { fromTime } : {}),
    ...(toTime !== undefined ? { toTime } : {}),
    ...(txHash !== undefined ? { txHash } : {}),
    ...(contractId !== undefined ? { contractId } : {}),
    ...(contractIds !== undefined ? { contractIds } : {}),
    ...(type !== undefined ? { type: type as 'contract' | 'system' } : {}),
    ...(address !== undefined ? { address } : {}),
    ...(addressPosition !== undefined ? { addressPosition } : {}),
    ...(search !== undefined && search !== '' ? { search } : {}),
    ...(transactionIndex !== undefined ? { transactionIndex } : {}),
    ...(operationIndex !== undefined ? { operationIndex } : {}),
    ...(typedField !== undefined ? { typedField } : {}),
    ...(typedValue !== undefined ? { typedValue } : {}),
    ...(typedGt !== undefined ? { typedGt } : {}),
    ...(typedGte !== undefined ? { typedGte } : {}),
    ...(typedLt !== undefined ? { typedLt } : {}),
    ...(typedLte !== undefined ? { typedLte } : {}),
    ...(cursor ? { cursor } : {}),
    ...(successfulOnly !== undefined ? { successfulOnly } : {}),
    ...(topics ? { topics } : {}),
    ...(topicTypes ? { topicTypes } : {}),
    ...(indexedAfter !== undefined ? { indexedAfter } : {}),
  };
}

function typedIntegerParam(params: URLSearchParams, name: string): string | undefined {
  const raw = params.get(name);
  if (raw === null) return undefined;
  if (!TYPED_INTEGER.test(raw)) {
    throw ApiError.badRequest(`"${name}" must be an integer, got "${raw}".`, name);
  }
  const value = BigInt(raw);
  if (value < MIN_TYPED_INTEGER || value > MAX_TYPED_INTEGER) {
    throw ApiError.badRequest(`"${name}" must fit a 128-bit integer (i128 or u128).`, name);
  }
  return value.toString();
}

/**
 * Translate a JSON object filter into an `EventQuery`, the object form of
 * `parseEventQuery`. Used by `POST /batch`.
 *
 * Values arrive already decoded from JSON, so types are checked strictly
 * rather than parsed from strings. The same constraints apply: `typedField`
 * requires a typed value or bound, `contractId` and `contractIds` are
 * mutually exclusive, and `addressPosition` needs `address`.
 */
export function parseEventQueryObject(input: unknown): EventQuery {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw ApiError.badRequest('Each batch query must be a JSON object.');
  }
  const obj = input as Record<string, unknown>;

  const limit = obj['limit'];
  if (limit !== undefined) {
    if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > MAX_QUERY_LIMIT) {
      throw ApiError.badRequest(`"limit" must be an integer between 1 and ${MAX_QUERY_LIMIT}.`, 'limit');
    }
  }

  const indexedAfterRaw = obj['indexedAfter'];
  let indexedAfter: string | undefined;
  if (indexedAfterRaw !== undefined && indexedAfterRaw !== '') {
    if (typeof indexedAfterRaw !== 'string') {
      throw ApiError.badRequest(`"indexedAfter" must be an ISO-8601 timestamp.`, 'indexedAfter');
    }
    const t = Date.parse(indexedAfterRaw);
    if (Number.isNaN(t)) {
      throw ApiError.badRequest(`"indexedAfter" must be an ISO-8601 timestamp, got "${indexedAfterRaw}".`, 'indexedAfter');
    }
    indexedAfter = new Date(t).toISOString();
  }

  const order = obj['order'];
  if (order !== undefined && order !== 'asc' && order !== 'desc') {
    throw ApiError.badRequest(`"order" must be "asc" or "desc".`, 'order');
  }

  const direction = obj['direction'];
  if (direction !== undefined && direction !== 'forward' && direction !== 'backward') {
    throw ApiError.badRequest(`"direction" must be "forward" or "backward".`, 'direction');
  }

  const fromLedger = obj['fromLedger'];
  const toLedger = obj['toLedger'];
  for (const [name, value] of [['fromLedger', fromLedger], ['toLedger', toLedger]] as const) {
    if (value !== undefined && (!Number.isInteger(value) || (value as number) < 0)) {
      throw ApiError.badRequest(`"${name}" must be a non-negative integer.`, name);
    }
  }
  if (fromLedger !== undefined && toLedger !== undefined && (fromLedger as number) > (toLedger as number)) {
    throw ApiError.badRequest(`"fromLedger" (${fromLedger}) must not be greater than "toLedger" (${toLedger}).`, 'fromLedger');
  }

  const fromTime = obj['fromTime'];
  const toTime = obj['toTime'];
  for (const [name, value] of [['fromTime', fromTime], ['toTime', toTime]] as const) {
    if (value !== undefined && (!Number.isInteger(value) || (value as number) < 0)) {
      throw ApiError.badRequest(`"${name}" must be a non-negative integer of epoch seconds.`, name);
    }
  }
  if (fromTime !== undefined && toTime !== undefined && (fromTime as number) > (toTime as number)) {
    throw ApiError.badRequest('"fromTime" must not be after "toTime".', 'fromTime');
  }

  const txHash = obj['txHash'];
  if (txHash !== undefined && (typeof txHash !== 'string' || !TX_HASH.test(txHash))) {
    throw ApiError.badRequest('"txHash" must be a 64-character hex string.', 'txHash');
  }

  const address = obj['address'];
  if (address !== undefined && typeof address !== 'string') {
    throw ApiError.badRequest('"address" must be a string.', 'address');
  }
  if (address !== undefined) assertAddress(address);

  const addressPosition = obj['addressPosition'];
  if (addressPosition !== undefined && typeof addressPosition !== 'string') {
    throw ApiError.badRequest('"addressPosition" must be a string.', 'addressPosition');
  }
  if (addressPosition !== undefined && !ADDRESS_POSITION.test(addressPosition)) {
    throw ApiError.badRequest(
      `"addressPosition" must be "topic0".."topicN" or "value", got "${addressPosition}".`,
      'addressPosition',
    );
  }
  if (addressPosition !== undefined && address === undefined) {
    throw ApiError.badRequest('"addressPosition" needs "address".', 'addressPosition');
  }

  const search = obj['search'];
  if (search !== undefined && typeof search !== 'string') {
    throw ApiError.badRequest('"search" must be a string.', 'search');
  }

  const transactionIndex = obj['transactionIndex'];
  const operationIndex = obj['operationIndex'];
  for (const [name, value] of [['transactionIndex', transactionIndex], ['operationIndex', operationIndex]] as const) {
    if (value !== undefined && (!Number.isInteger(value) || (value as number) < 0)) {
      throw ApiError.badRequest(`"${name}" must not be negative, got ${value}.`, name);
    }
  }

  const typedField = obj['typedField'];
  const typedValue = obj['typedValue'];
  const typedGt = obj['typedGt'];
  const typedGte = obj['typedGte'];
  const typedLt = obj['typedLt'];
  const typedLte = obj['typedLte'];
  const hasTypedConstraint = [typedValue, typedGt, typedGte, typedLt, typedLte].some(
    (value) => value !== undefined,
  );
  if ((typedField === undefined) !== !hasTypedConstraint || typedField === '') {
    throw ApiError.badRequest(
      '"typedField" is required with at least one of "typedValue", "typedGt", "typedGte", "typedLt" or "typedLte".',
      'typedField',
    );
  }
  if (typedField !== undefined && typeof typedField !== 'string') {
    throw ApiError.badRequest('"typedField" must be a string.', 'typedField');
  }
  for (const [name, value] of [['typedValue', typedValue], ['typedGt', typedGt], ['typedGte', typedGte], ['typedLt', typedLt], ['typedLte', typedLte]] as const) {
    if (value !== undefined && typeof value !== 'string') {
      throw ApiError.badRequest(`"${name}" must be a string.`, name);
    }
    if (name !== 'typedValue' && !TYPED_INTEGER.test(value as string)) {
      throw ApiError.badRequest(`"${name}" must be an integer, got "${value}".`, name);
    }
    if (name !== 'typedValue') {
      const big = BigInt(value as string);
      if (big < MIN_TYPED_INTEGER || big > MAX_TYPED_INTEGER) {
        throw ApiError.badRequest(`"${name}" must fit a signed 64-bit integer.`, name);
      }
    }
  }

  const contractIdRaw = obj['contractId'];
  const contractIdsRaw = obj['contractIds'];
  if (contractIdRaw !== undefined && contractIdsRaw !== undefined) {
    throw ApiError.badRequest('Use either "contractId" or "contractIds", not both.', 'contractIds');
  }
  let contractId: string | undefined;
  if (contractIdRaw !== undefined) {
    if (typeof contractIdRaw !== 'string') throw ApiError.badRequest('"contractId" must be a string.', 'contractId');
    contractId = assertContractId(contractIdRaw);
  }
  let contractIds: string[] | undefined;
  if (contractIdsRaw !== undefined) {
    if (!Array.isArray(contractIdsRaw) || contractIdsRaw.some((id) => typeof id !== 'string')) {
      throw ApiError.badRequest('"contractIds" must be an array of contract id strings.', 'contractIds');
    }
    const ids = [...new Set(contractIdsRaw.map((id) => id.trim()).filter((id) => id !== ''))];
    if (ids.length === 0) {
      throw ApiError.badRequest('"contractIds" was empty.', 'contractIds');
    }
    if (ids.length > MAX_CONTRACT_IDS) {
      throw ApiError.badRequest(
        `At most ${MAX_CONTRACT_IDS} "contractIds" per request, got ${ids.length}.`,
        'contractIds',
      );
    }
    for (const id of ids) {
      if (!CONTRACT_ID.test(id)) {
        throw ApiError.badRequest(
          `"${id}" is not a contract id. Expected a StrKey starting with C, 56 characters long.`,
          'contractIds',
        );
      }
    }
    contractIds = ids;
  }

  const type = obj['type'];
  if (type !== undefined && type !== 'contract' && type !== 'system') {
    throw ApiError.badRequest(`"type" must be "contract" or "system".`, 'type');
  }

  const successfulOnly = obj['successfulOnly'];
  if (successfulOnly !== undefined && typeof successfulOnly !== 'boolean') {
    throw ApiError.badRequest('"successfulOnly" must be true or false.', 'successfulOnly');
  }

  const topics = obj['topics'];
  if (topics !== undefined) {
    if (!Array.isArray(topics) || topics.some((t) => t !== null && typeof t !== 'string')) {
      throw ApiError.badRequest('"topics" must be an array of strings (null for a wildcard).', 'topics');
    }
  }

  const topicTypes = obj['topicTypes'];
  if (topicTypes !== undefined) {
    if (!Array.isArray(topicTypes) || topicTypes.some((t) => t !== null && typeof t !== 'string')) {
      throw ApiError.badRequest('"topicTypes" must be an array of strings (null for untyped).', 'topicTypes');
    }
    for (const t of topicTypes as (string | null)[]) {
      if (t !== null && t !== '' && !SCVAL_TYPE.test(t)) {
        throw ApiError.badRequest(
          `"topicType" must be a ScVal type such as symbol, string, address, u32 or i128, got "${t}".`,
          'topicTypes',
        );
      }
    }
  }

  const cursor = obj['cursor'];
  if (cursor !== undefined && typeof cursor !== 'string') {
    throw ApiError.badRequest('"cursor" must be a string.', 'cursor');
  }

  const result: EventQuery = {};
  if (limit !== undefined) result.limit = limit as EventQuery['limit'];
  if (order !== undefined) result.order = order as EventQuery['order'];
  if (direction !== undefined) result.direction = direction as EventQuery['direction'];
  if (fromLedger !== undefined) result.fromLedger = fromLedger as EventQuery['fromLedger'];
  if (toLedger !== undefined) result.toLedger = toLedger as EventQuery['toLedger'];
  if (fromTime !== undefined) result.fromTime = fromTime as EventQuery['fromTime'];
  if (toTime !== undefined) result.toTime = toTime as EventQuery['toTime'];
  if (txHash !== undefined) result.txHash = txHash as EventQuery['txHash'];
  if (contractId !== undefined) result.contractId = contractId as EventQuery['contractId'];
  if (contractIds !== undefined) result.contractIds = contractIds as EventQuery['contractIds'];
  if (type !== undefined) result.type = type as EventQuery['type'];
  if (address !== undefined) result.address = address as EventQuery['address'];
  if (addressPosition !== undefined) result.addressPosition = addressPosition as EventQuery['addressPosition'];
  if (search !== undefined && search !== '') result.search = search;
  if (transactionIndex !== undefined) result.transactionIndex = transactionIndex as EventQuery['transactionIndex'];
  if (operationIndex !== undefined) result.operationIndex = operationIndex as EventQuery['operationIndex'];
  if (typedField !== undefined) result.typedField = typedField as EventQuery['typedField'];
  if (typedValue !== undefined) result.typedValue = typedValue as EventQuery['typedValue'];
  if (typedGt !== undefined) result.typedGt = typedGt as EventQuery['typedGt'];
  if (typedGte !== undefined) result.typedGte = typedGte as EventQuery['typedGte'];
  if (typedLt !== undefined) result.typedLt = typedLt as EventQuery['typedLt'];
  if (typedLte !== undefined) result.typedLte = typedLte as EventQuery['typedLte'];
  if (cursor !== undefined) result.cursor = cursor as EventQuery['cursor'];
  if (successfulOnly !== undefined) result.successfulOnly = successfulOnly as EventQuery['successfulOnly'];
  if (topics !== undefined) result.topics = topics as EventQuery['topics'];
  if (topicTypes !== undefined) result.topicTypes = topicTypes as EventQuery['topicTypes'];
  if (indexedAfter !== undefined) result.indexedAfter = indexedAfter as EventQuery['indexedAfter'];
  return result;
}

/** A comma-separated `contractIds` list: validated, de-duplicated and capped at MAX_CONTRACT_IDS. */
function parseContractIds(raw: string | null, resolve: ContractResolver): string[] | undefined {
  if (raw === null || raw === '') return undefined;
  const ids = [...new Set(raw.split(',').map((id) => resolve(id.trim(), 'contractIds')).filter((id) => id !== ''))];
  if (ids.length === 0) return undefined;
  if (ids.length > MAX_CONTRACT_IDS) {
    throw ApiError.badRequest(
      `At most ${MAX_CONTRACT_IDS} "contractIds" per request, got ${ids.length}.`,
      'contractIds',
    );
  }
  for (const id of ids) {
    if (!CONTRACT_ID.test(id)) {
      throw ApiError.badRequest(
        `"${id}" is not a contract id. Expected a StrKey starting with C, 56 characters long.`,
        'contractIds',
      );
    }
  }
  return ids;
}

/** Ceiling on a batch lookup, so one request cannot ask for unbounded work. */
export const MAX_BATCH_IDS = 100;

/** Most filter objects one `POST /batch` request may carry. */
export const MAX_BATCH_QUERIES = 10;

/**
 * Parse `?ids=a,b,c` into the list to resolve, preserving the caller's order.
 *
 * Returns undefined when the parameter is absent, which is what keeps the
 * ordinary filter path untouched. An explicitly empty `ids=` is a caller
 * mistake rather than "every event", so it is rejected.
 */
export function parseIds(params: URLSearchParams): string[] | undefined {
  const raw = params.get('ids');
  if (raw === null) return undefined;

  const ids = raw
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '');

  if (ids.length === 0) {
    throw ApiError.badRequest('"ids" was empty. Omit it to query without a batch.', 'ids');
  }
  if (ids.length > MAX_BATCH_IDS) {
    throw ApiError.badRequest(
      `At most ${MAX_BATCH_IDS} "ids" per request, got ${ids.length}.`,
      'ids',
    );
  }
  // Duplicates would make the response shorter than the request for no stated
  // reason, so they are rejected rather than quietly collapsed.
  const unique = new Set(ids);
  if (unique.size !== ids.length) {
    throw ApiError.badRequest('"ids" contained duplicates.', 'ids');
  }
  return ids;
}

/**
 * Repeated `?topic=` parameters form a topic *prefix*, positionally.
 * `*` is a wildcard for one position: `?topic=*&topic=order` matches any event
 * whose second topic is `order`. Any depth works: positions 4+ are served by
 * the event_topics side table (#164).
 */
export function parseTopics(params: URLSearchParams): (string | null)[] | undefined {
  const topics = params.getAll('topic');
  if (topics.length === 0) return undefined;
  return topics.map((t) => (t === '*' || t === '' ? null : t));
}

/**
 * Repeated `?topicType=` parameters, positional like `?topic=` (#146):
 * `?topic=transfer&topicType=symbol` matches the symbol `transfer` and not the
 * string `"transfer"`. `*` or an empty value leaves a position untyped, so a
 * request without `topicType` behaves exactly as it always has.
 */
export function parseTopicTypes(params: URLSearchParams): (string | null)[] | undefined {
  const types = params.getAll('topicType');
  if (types.length === 0) return undefined;
  return types.map((t) => {
    if (t === '*' || t === '') return null;
    if (!SCVAL_TYPE.test(t)) {
      throw ApiError.badRequest(
        `"topicType" must be a ScVal type such as symbol, string, address, u32 or i128, got "${t}".`,
        'topicType',
      );
    }
    return t;
  });
}

/** Top-level properties of an event that `?fields=` can select. */
export const EVENT_FIELDS = [
  'id',
  'contractId',
  'type',
  'ledger',
  'ledgerClosedAt',
  'txHash',
  'transactionIndex',
  'operationIndex',
  'inSuccessfulContractCall',
  'topics',
  'topicsXdr',
  'value',
  'valueXdr',
  'decodeError',
  'indexedAt',
  'typed',
  'topicsScVal',
  'valueScVal',
] as const;

/**
 * Parse `?fields=id,ledger,topics` into the event properties to return.
 *
 * Returns undefined when absent, which keeps the default (everything) and so
 * the response unchanged for existing clients. Unknown names are rejected
 * rather than ignored: a typo would otherwise silently return fewer fields.
 */
export function parseFields(params: URLSearchParams): Set<string> | undefined {
  const raw = params.get('fields');
  if (raw === null) return undefined;

  const fields = raw
    .split(',')
    .map((f) => f.trim())
    .filter((f) => f !== '');
  if (fields.length === 0) {
    throw ApiError.badRequest('"fields" was empty. Omit it to return every field.', 'fields');
  }
  const unknown = fields.filter((f) => !(EVENT_FIELDS as readonly string[]).includes(f));
  if (unknown.length > 0) {
    throw ApiError.badRequest(
      `Unknown "fields": ${unknown.join(', ')}. Valid fields: ${EVENT_FIELDS.join(', ')}.`,
      'fields',
    );
  }
  return new Set(fields);
}

/** Keep only the selected properties of each event. A no-op when `fields` is undefined. */
export function selectFields<T extends object>(events: T[], fields: Set<string> | undefined): Partial<T>[] {
  if (!fields) return events;
  return events.map(
    (event) => Object.fromEntries(Object.entries(event).filter(([key]) => fields.has(key))) as Partial<T>,
  );
}

const BUCKETS: readonly TimeBucket[] = ['minute', 'hour', 'day'];

export interface ActivityQuery {
  bucket: TimeBucket;
  /** Inclusive lower bound, epoch seconds. */
  from?: number;
  /** Inclusive upper bound, epoch seconds. */
  to?: number;
  topics?: (string | null)[];
  successfulOnly?: boolean;
}

/** Parse `?bucket=hour&from=…&to=…` for the activity endpoint. */
export function parseActivityQuery(params: URLSearchParams): ActivityQuery {
  const bucket = params.get('bucket') ?? 'hour';
  if (!(BUCKETS as readonly string[]).includes(bucket)) {
    throw ApiError.badRequest(
      `"bucket" must be one of ${BUCKETS.join(', ')}, got "${bucket}".`,
      'bucket',
    );
  }
  const from = timeParam(params, 'from');
  const to = timeParam(params, 'to');
  if (from !== undefined && to !== undefined && from > to) {
    throw ApiError.badRequest('"from" must not be after "to".', 'from');
  }
  const topics = parseTopics(params);
  const { successfulOnly } = parseSuccessFilter(params);
  return {
    bucket: bucket as TimeBucket,
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(topics ? { topics } : {}),
    ...(successfulOnly !== undefined ? { successfulOnly } : {}),
  };
}

/**
 * Resolve the success-filter pair (#357): unsuccessful events are excluded by
 * default and `includeUnsuccessful=true` opts back in. `successfulOnly` still
 * works and is honoured when given; combining it with `includeUnsuccessful` is
 * contradictory and rejected rather than silently resolved one way.
 *
 * Returns `{ successfulOnly: true }` when neither parameter is present, so the
 * store sees the same filter every caller used to get by passing
 * `successfulOnly=true` explicitly.
 */
function parseSuccessFilter(params: URLSearchParams): { successfulOnly: boolean | undefined } {
  const successfulOnly = boolParam(params, 'successfulOnly');
  const includeUnsuccessful = boolParam(params, 'includeUnsuccessful');
  if (includeUnsuccessful !== undefined && successfulOnly !== undefined) {
    throw ApiError.badRequest(
      'Use either "successfulOnly" or "includeUnsuccessful", not both.',
      'includeUnsuccessful',
    );
  }
  if (includeUnsuccessful !== undefined) {
    return { successfulOnly: includeUnsuccessful ? false : true };
  }
  if (successfulOnly !== undefined) {
    return { successfulOnly };
  }
  return { successfulOnly: true };
}

const AGGREGATE_OPS: readonly AggregateOp[] = ['sum', 'count', 'min', 'max', 'avg'];

/** Parse `?op=sum` for the aggregate endpoint. */
export function parseAggregateOp(params: URLSearchParams): AggregateOp {
  const raw = params.get('op');
  if (raw === null || raw === '') {
    throw ApiError.badRequest('"op" must be one of sum, count, min, max, avg.', 'op');
  }
  if (!(AGGREGATE_OPS as readonly string[]).includes(raw)) {
    throw ApiError.badRequest(`"op" must be one of ${AGGREGATE_OPS.join(', ')}, got "${raw}".`, 'op');
  }
  return raw as AggregateOp;
}

/** Parse `?bucket=hour` for the aggregate endpoint. Omitted means no bucketing. */
export function parseAggregateBucket(params: URLSearchParams): TimeBucket | undefined {
  const raw = params.get('bucket');
  if (raw === null || raw === '') return undefined;
  if (!(BUCKETS as readonly string[]).includes(raw)) {
    throw ApiError.badRequest(
      `"bucket" must be one of ${BUCKETS.join(', ')}, got "${raw}".`,
      'bucket',
    );
  }
  return raw as TimeBucket;
}

/** Parse `?typedField=` for the aggregate endpoint (required). */
export function parseAggregateField(params: URLSearchParams): string {
  const raw = params.get('typedField');
  if (raw === null || raw === '') {
    throw ApiError.badRequest('"typedField" is required for the aggregate endpoint.', 'typedField');
  }
  return raw;
}
