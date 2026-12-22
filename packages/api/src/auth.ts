import type { IncomingMessage } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { apiKeyPrefix, verifyApiKeyHash, type ApiKeyRecord } from '@soroban-lens/store';

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

export type ApiKeyScope = 'read' | 'admin';

interface ApiKeyEntry {
  name: string;
  digest: Buffer;
  scope: ApiKeyScope;
  /** When the key stops working (ms since epoch), or undefined for never (#452). */
  expiresAt?: number | undefined;
}

/** What `GET /admin/keys` shows about a key: never the key or its digest. */
export interface ApiKeyInfo {
  name: string;
  scope: ApiKeyScope;
  /** ISO-8601, or null when the key does not expire. */
  expiresAt: string | null;
  expired: boolean;
  /** True when it expires within the warning window but has not yet. */
  expiringSoon: boolean;
  /** Seconds until expiry (negative once expired), or null. */
  expiresInSeconds: number | null;
}

/** The outcome of checking a request's key. */
export type KeyCheck =
  | { ok: true; entry: ApiKeyEntry | undefined }
  | { ok: false; reason: 'missing' | 'invalid' }
  | { ok: false; reason: 'expired'; entry: ApiKeyEntry };

export interface ApiKeyAuthenticatorOptions {
  /** The clock, in ms since epoch. Injectable so expiry can be tested. @default Date.now */
  now?: () => number;
  /** How far ahead a key counts as "expiring soon". @default 14 days */
  expiryWarningMs?: number;
}

export const DEFAULT_KEY_EXPIRY_WARNING_MS = 14 * 24 * 60 * 60 * 1000;

/** `2027-01-31` (midnight UTC) or a full ISO-8601 time. */
function parseExpiry(raw: string): number | undefined {
  const value = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}([Tt ][0-9:.]+([Zz]|[+-]\d{2}:?\d{2})?)?$/.test(value)) return undefined;
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Parse a configured key entry.
 *
 * Supported formats:
 * - `name:key:scope` — named key with an explicit `read` or `admin` scope.
 * - `name:key:scope:expiry` — the same, expiring at `expiry` (#452): a date
 *   (`2027-01-31`, midnight UTC) or an ISO-8601 time (`2027-01-31T12:00:00Z`).
 *   Everything after the third colon is the expiry, so the time's own colons
 *   are fine.
 * - `key` — legacy plain key, treated as `admin` for backward compatibility.
 */
const parseEntry = (raw: string): ApiKeyEntry | undefined => {
  const value = raw.trim();
  if (value === '') return undefined;
  const parts = value.split(':');
  if (parts.length >= 4) {
    const [name, key, scope] = parts.slice(0, 3).map((p) => p.trim());
    const expiresAt = parseExpiry(parts.slice(3).join(':'));
    if (name && key && (scope === 'read' || scope === 'admin')) {
      if (expiresAt === undefined) {
        throw new Error(
          `API key "${name}" has an unreadable expiry "${parts.slice(3).join(':')}": use a date (2027-01-31) or an ISO-8601 time.`,
        );
      }
      return { name, digest: digest(key), scope, expiresAt };
    }
  }
  if (parts.length === 3) {
    const [name, key, scope] = parts.map((p) => p.trim());
    if (name && key && (scope === 'read' || scope === 'admin')) {
      return { name, digest: digest(key), scope };
    }
  }
  return { name: 'legacy', digest: digest(value), scope: 'admin' };
};

/**
 * Optional API-key check.
 *
 * Keys are compared as SHA-256 digests with `timingSafeEqual`, so neither a key's
 * length nor how many leading characters matched leaks through response time.
 *
 * Keys may be configured as `name:key:scope` (scopes `read`, `admin`). A plain
 * `key` entry keeps working and is treated as `admin`.
 */
export class ApiKeyAuthenticator {
  readonly #entries: ApiKeyEntry[];
  /** Hashed keys from the database (#453), grouped by prefix so a lookup hashes one or two candidates, not every key. */
  #stored = new Map<string, ApiKeyRecord[]>();
  readonly #now: () => number;
  readonly #warningMs: number;

  /**
   * @param storedKeys hashed keys from the database (#453); may also be passed as the second argument.
   * @throws when an entry's expiry cannot be read, so a typo fails at startup, not silently.
   */
  constructor(
    keys: string[],
    optionsOrStoredKeys: ApiKeyAuthenticatorOptions | readonly ApiKeyRecord[] = {},
    storedKeys: readonly ApiKeyRecord[] = [],
  ) {
    const options: ApiKeyAuthenticatorOptions = Array.isArray(optionsOrStoredKeys) ? {} : (optionsOrStoredKeys as ApiKeyAuthenticatorOptions);
    if (Array.isArray(optionsOrStoredKeys)) storedKeys = optionsOrStoredKeys;
    this.#now = options.now ?? Date.now;
    this.#warningMs = options.expiryWarningMs ?? DEFAULT_KEY_EXPIRY_WARNING_MS;
    this.#entries = keys.map(parseEntry).filter((e): e is ApiKeyEntry => e !== undefined);
    this.setStoredKeys(storedKeys);
  }

  /**
   * Replace the hashed keys (from `api_keys`). Called again on a refresh, so a
   * key created or revoked with `lens keys` takes effect without a restart.
   */
  setStoredKeys(records: readonly ApiKeyRecord[]): void {
    const byPrefix = new Map<string, ApiKeyRecord[]>();
    for (const record of records) {
      if (record.revokedAt) continue;
      const bucket = byPrefix.get(record.prefix);
      if (bucket) bucket.push(record);
      else byPrefix.set(record.prefix, [record]);
    }
    this.#stored = byPrefix;
  }

  #expired(entry: ApiKeyEntry): boolean {
    return entry.expiresAt !== undefined && this.#now() >= entry.expiresAt;
  }

  /**
   * Check the request's key: unknown, expired, or fine. An expired key is still
   * identified, so the error can name it and say when it expired.
   */
  check(req: IncomingMessage): KeyCheck {
    if (!this.enabled) return { ok: true, entry: undefined };
    if (!this.presentedKey(req)) return { ok: false, reason: 'missing' };
    const entry = this.#match(req);
    if (!entry) return { ok: false, reason: 'invalid' };
    if (this.#expired(entry)) return { ok: false, reason: 'expired', entry };
    return { ok: true, entry };
  }

  /** Every configured key, soonest expiry first, without the key material. */
  list(): ApiKeyInfo[] {
    const now = this.#now();
    return this.#entries
      .map((e) => ({
        name: e.name,
        scope: e.scope,
        expiresAt: e.expiresAt === undefined ? null : new Date(e.expiresAt).toISOString(),
        expired: this.#expired(e),
        expiringSoon: e.expiresAt !== undefined && !this.#expired(e) && e.expiresAt - now <= this.#warningMs,
        expiresInSeconds: e.expiresAt === undefined ? null : Math.floor((e.expiresAt - now) / 1000),
      }))
      .sort((a, b) => (a.expiresInSeconds ?? Infinity) - (b.expiresInSeconds ?? Infinity));
  }

  /** Keys that expire within `withinMs` (default: the warning window) and have not yet. */
  expiringSoon(withinMs: number = this.#warningMs): ApiKeyInfo[] {
    return this.list().filter((k) => !k.expired && k.expiresInSeconds !== null && k.expiresInSeconds * 1000 <= withinMs);
  }

  /** Whether any key is configured. When false every request is allowed, as before auth existed. */
  get enabled(): boolean {
    return this.#entries.length > 0 || this.#stored.size > 0;
  }

  /** `X-API-Key: <key>` or `Authorization: Bearer <key>`. */
  presentedKey(req: IncomingMessage): string | undefined {
    const header = req.headers['x-api-key'];
    const direct = (Array.isArray(header) ? header[0] : header)?.trim();
    if (direct) return direct;
    const authorization = req.headers.authorization;
    const match = authorization ? /^Bearer\s+(.+)$/i.exec(authorization.trim()) : null;
    return match?.[1]?.trim();
  }

  /** Resolve the presented key to its configured entry, or `undefined` when unknown or expired. */
  identify(req: IncomingMessage): ApiKeyEntry | undefined {
    const entry = this.#match(req);
    return entry && !this.#expired(entry) ? entry : undefined;
  }

  #match(req: IncomingMessage): ApiKeyEntry | undefined {
    const presented = this.presentedKey(req);
    if (!presented) return undefined;
    const candidate = digest(presented);
    // No early exit: every configured key is compared.
    let match: ApiKeyEntry | undefined;
    for (const entry of this.#entries) {
      if (timingSafeEqual(entry.digest, candidate)) match = entry;
    }
    if (match) return match;
    // Stored keys: the prefix narrows to (almost always) one record, then the
    // salted hash is compared in constant time.
    for (const record of this.#stored.get(apiKeyPrefix(presented)) ?? []) {
      if (verifyApiKeyHash(presented, record.salt, record.hash)) {
        match = { name: record.name, digest: candidate, scope: record.scope };
      }
    }
    return match;
  }

  /** Name of the key that made the request, for logging/counting. Never the key itself. */
  keyName(req: IncomingMessage): string | undefined {
    return this.identify(req)?.name;
  }

  /** Whether the presented key is known and carries the required scope. */
  hasScope(req: IncomingMessage, scope: ApiKeyScope): boolean {
    if (!this.enabled) return true;
    const entry = this.identify(req);
    if (!entry) return false;
    return scope === 'read' ? entry.scope === 'read' || entry.scope === 'admin' : entry.scope === 'admin';
  }

  isAuthorized(req: IncomingMessage): boolean {
    if (!this.enabled) return true;
    return this.identify(req) !== undefined;
  }
}
