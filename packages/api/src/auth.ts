import type { IncomingMessage } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { apiKeyPrefix, verifyApiKeyHash, type ApiKeyRecord } from '@soroban-lens/store';

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

export type ApiKeyScope = 'read' | 'admin';

interface ApiKeyEntry {
  name: string;
  digest: Buffer;
  scope: ApiKeyScope;
}

/**
 * Parse a configured key entry.
 *
 * Supported formats:
 * - `name:key:scope` — named key with an explicit `read` or `admin` scope.
 * - `key` — legacy plain key, treated as `admin` for backward compatibility.
 */
const parseEntry = (raw: string): ApiKeyEntry | undefined => {
  const value = raw.trim();
  if (value === '') return undefined;
  const parts = value.split(':');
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

  constructor(keys: string[], storedKeys: readonly ApiKeyRecord[] = []) {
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

  /** Resolve the presented key to its configured entry, or `undefined` when unknown. */
  identify(req: IncomingMessage): ApiKeyEntry | undefined {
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
