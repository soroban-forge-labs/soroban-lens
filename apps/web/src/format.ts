import type { DecodedValue, LensEvent, TypedEvent } from './types.js';

/** Shorten a contract id or hash for table display: "CDLZFC3S…U2HHGCYSC". */
export function truncate(value: string, head = 8, tail = 8): string {
  // Show full string if it's short enough, otherwise truncate with ellipsis
  return value.length <= head + tail + 1 ? value : `${value.slice(0, head)}…${value.slice(-tail)}`;
}

/**
 * One-line summary of a decoded value, for the collapsed table row.
 * Structured values are summarised by shape rather than dumped, so a row stays
 * one line no matter what the contract emitted.
 */
export function summarise(decoded: DecodedValue): string {
  const { type, value } = decoded;
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `${type}[${value.length}]`;
  if (typeof value === 'object') return `${type}{${Object.keys(value).length}}`;
  const text = String(value);
  return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}

/**
 * One-line summary of a typed event's data fields, for the collapsed row:
 * "amount=11000000". Topic fields are left out — the topic column already
 * shows the event, and the data is what a reader scans the column for.
 * Falls back to every field when the event carries no data fields at all.
 */
export function summariseTyped(typed: TypedEvent): string {
  const data = typed.fields.filter((f) => f.location === 'data');
  const fields = data.length > 0 ? data : typed.fields;
  const text = fields
    .map((f) => `${f.name}=${summarise({ type: f.type, value: f.value })}`)
    .join(', ');
  return text.length > 80 ? `${text.slice(0, 77)}…` : text;
}

/** Topic list rendered as a compact path: "transfer / GABC…XYZ". */
export function topicPath(topics: DecodedValue[]): string {
  return topics.map((t) => summarise(t)).join(' / ');
}

/** "3m ago" — relative time, since event tables are read newest-first. */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return iso;
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/**
 * Exact timestamp for the `title` attribute, so the precise time is always
 * available on hover regardless of the relative/absolute toggle.
 */
export function exactTime(iso: string): string {
  const then = new Date(iso);
  return Number.isFinite(then.getTime()) ? then.toISOString() : iso;
}

/**
 * Absolute form of a timestamp for the toggle: "2024-01-02 15:04:05 UTC".
 * Falls back to the raw input when it is not a parseable date.
 */
export function absoluteTime(iso: string): string {
  const then = new Date(iso);
  if (!Number.isFinite(then.getTime())) return iso;
  return `${then.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

/**
 * The event exactly as the API returned it (`GET /events/:id` shape), as
 * pretty-printed JSON, for the row's "Copy JSON" action (#241).
 */
export function eventJson(event: LensEvent): string {
  return JSON.stringify(event, null, 2);
}

/** Pretty-print a decoded payload for the expanded row. */
export function prettyJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/**
 * Format a SAC i128 amount (stroops, 7 decimals) as a human-readable string.
 * Uses BigInt arithmetic to handle values above Number.MAX_SAFE_INTEGER exactly.
 * Returns the raw string unchanged if it is not a valid integer.
 */
export function formatSacAmount(raw: string): string {
  const str = String(raw).trim();
  if (!/^-?\d+$/.test(str)) return str;
  const neg = str.startsWith('-');
  const abs = BigInt(neg ? str.slice(1) : str);
  const divisor = BigInt(10_000_000);
  const whole = abs / divisor;
  const frac = abs % divisor;
  const fracStr = frac.toString().padStart(7, '0').replace(/0+$/, '');
  const formatted = fracStr.length > 0 ? `${whole}.${fracStr}` : `${whole}`;
  return neg ? `-${formatted}` : formatted;
}
