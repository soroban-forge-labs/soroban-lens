import { ContractTypedDecoder } from './spec.js';
import type { ContractSpecRecord, EventQuery, LensEvent, TypedEvent } from './types.js';

const INTEGER_TYPE = /^(?:[iu](?:8|32|64|128|256)|timepoint|duration)$/i;
const MIN_SQLITE_INTEGER = -(1n << 63n);
const MAX_SQLITE_INTEGER = (1n << 63n) - 1n;

/**
 * #396/#397: range filters accept any i128 or u128 value. Wider integers
 * (i256/u256) are stored exactly too, as long as they fit DECIMAL_DIGITS.
 */
export const MIN_TYPED_RANGE_INTEGER = -(1n << 127n);
export const MAX_TYPED_RANGE_INTEGER = (1n << 128n) - 1n;
/** u128 max has 39 digits, so 39 holds every 128-bit value exactly. */
export const DECIMAL_DIGITS = 39;
const DECIMAL_LIMIT = 10n ** BigInt(DECIMAL_DIGITS);

/**
 * Zero-padded sortable text for an exact integer, used by SQLite (#396):
 * `1` + 39 digits for v >= 0, and `0` + the nine's complement of |v|'s 39
 * digits for v < 0. Plain string comparison then orders values numerically.
 * Returns null when |v| does not fit in 39 digits.
 */
export function encodeSortableDecimal(value: bigint): string | null {
  const magnitude = value < 0n ? -value : value;
  if (magnitude >= DECIMAL_LIMIT) return null;
  const digits = magnitude.toString().padStart(DECIMAL_DIGITS, '0');
  if (value >= 0n) return `1${digits}`;
  return `0${[...digits].map((d) => String(9 - Number(d))).join('')}`;
}

/** Inverse of encodeSortableDecimal. */
export function decodeSortableDecimal(encoded: string): bigint {
  const digits = encoded.slice(1);
  if (encoded[0] === '1') return BigInt(digits);
  return -BigInt([...digits].map((d) => String(9 - Number(d))).join(''));
}

export interface TypedFieldRow {
  name: string;
  type: string;
  textValue: string;
  numericValue: string | null;
  /** Exact decimal string of an integer field (any width up to 39 digits), else null (#396). */
  decimalValue: string | null;
}

export function decoderFromRecord(record: ContractSpecRecord | null): ContractTypedDecoder | null {
  return record ? ContractTypedDecoder.fromRecord(record) : null;
}

export function decodeTypedFields(decoder: ContractTypedDecoder | null, event: LensEvent): TypedFieldRow[] {
  const typed = decoder?.decode(event);
  return typed ? typedFieldsToRows(typed) : [];
}

export function validateTypedFieldQuery(query: EventQuery): void {
  const hasConstraint = [
    query.typedValue,
    query.typedGt,
    query.typedGte,
    query.typedLt,
    query.typedLte,
  ].some((value) => value !== undefined);
  if ((query.typedField === undefined) !== !hasConstraint || query.typedField === '') {
    throw new Error('typedField is required when filtering on typed field values');
  }
  for (const [name, value] of Object.entries({
    typedGt: query.typedGt,
    typedGte: query.typedGte,
    typedLt: query.typedLt,
    typedLte: query.typedLte,
  })) {
    if (value === undefined) continue;
    if (!/^-?(?:0|[1-9]\d*)$/.test(value)) {
      throw new Error(`${name} must be an integer`);
    }
    const integer = BigInt(value);
    if (integer < MIN_TYPED_RANGE_INTEGER || integer > MAX_TYPED_RANGE_INTEGER) {
      throw new Error(`${name} must fit a 128-bit integer (i128 or u128)`);
    }
  }
}

export function typedFieldsToRows(typed: TypedEvent): TypedFieldRow[] {
  return typed.fields.map((field) => {
    const textValue =
      typeof field.value === 'string'
        ? field.value
        : field.value === null || typeof field.value === 'number' || typeof field.value === 'boolean'
          ? String(field.value)
          : JSON.stringify(field.value);
    let numericValue: string | null = null;
    let decimalValue: string | null = null;
    if (INTEGER_TYPE.test(field.type) && /^-?(?:0|[1-9]\d*)$/.test(textValue)) {
      const integer = BigInt(textValue);
      if (integer >= MIN_SQLITE_INTEGER && integer <= MAX_SQLITE_INTEGER) numericValue = integer.toString();
      if (encodeSortableDecimal(integer) !== null) decimalValue = integer.toString();
    }
    return { name: field.name, type: field.type, textValue, numericValue, decimalValue };
  });
}
