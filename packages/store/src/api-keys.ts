import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

/*
 * API keys at rest (#453).
 *
 * A key is never stored. The table holds a random per-key salt, the hex
 * SHA-256 of salt + key, and the key's first characters (its prefix) for
 * people to tell keys apart and for the lookup index. Someone who can read
 * the database learns names, scopes and prefixes, and nothing that
 * authenticates.
 *
 * Why salted SHA-256 rather than bcrypt/scrypt: generated keys carry 192 bits
 * of randomness, so there is nothing for a slow hash to protect against a
 * brute-force guess, and a slow hash on every request would make "lookup stays
 * fast" impossible. The salt stops two databases (or two identical imported
 * legacy keys) from sharing hashes.
 */

export type ApiKeyStoreScope = 'read' | 'admin';

/** Characters of a key kept as its prefix: `lens_` plus 7 random characters for generated keys. */
export const API_KEY_PREFIX_LENGTH = 12;

/** What may be shown about a key: never the salt or hash. */
export interface StoredApiKey {
  id: number;
  name: string;
  prefix: string;
  scope: ApiKeyStoreScope;
  createdAt: string;
  revokedAt: string | null;
}

/** What the authenticator needs to check a presented key. */
export interface ApiKeyRecord extends StoredApiKey {
  salt: string;
  hash: string;
}

export interface CreatedApiKey {
  /** The full key. This is the only time it exists outside the client: show it once. */
  key: string;
  record: StoredApiKey;
}

export interface ImportedApiKey {
  record: StoredApiKey;
  /** False when this exact key was already stored (re-running an import is safe). */
  created: boolean;
}

export function apiKeyPrefix(key: string): string {
  return key.slice(0, API_KEY_PREFIX_LENGTH);
}

/** `lens_` + 32 characters of base64url: 192 random bits. */
export function generateApiKey(): string {
  return `lens_${randomBytes(24).toString('base64url')}`;
}

export function hashApiKey(key: string, salt: string): string {
  return createHash('sha256').update(salt).update('\0').update(key).digest('hex');
}

/** Constant-time comparison of a presented key against a stored salt and hash. */
export function verifyApiKeyHash(key: string, salt: string, hash: string): boolean {
  const expected = Buffer.from(hash, 'hex');
  const actual = Buffer.from(hashApiKey(key, salt), 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

interface Row {
  id: number | bigint;
  name: string;
  prefix: string;
  salt: string;
  hash: string;
  scope: ApiKeyStoreScope;
  created_at: string;
  revoked_at: string | null;
}

const toRecord = (r: Row): ApiKeyRecord => ({
  id: Number(r.id),
  name: r.name,
  prefix: r.prefix,
  salt: r.salt,
  hash: r.hash,
  scope: r.scope,
  createdAt: r.created_at,
  revokedAt: r.revoked_at,
});

const publicView = ({ salt: _s, hash: _h, ...rest }: ApiKeyRecord): StoredApiKey => rest;

function assertScope(scope: string): asserts scope is ApiKeyStoreScope {
  if (scope !== 'read' && scope !== 'admin') throw new Error(`scope must be "read" or "admin", got "${scope}"`);
}

function assertName(name: string): void {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) {
    throw new Error(`key name must be 1-64 characters of letters, digits, ".", "_" or "-", got "${name}"`);
  }
}

/** The `api_keys` table of a SQLite database at schema v14 or later. */
export class SqliteApiKeyStore {
  readonly #db: DatabaseSync;

  /** @throws when the database has no `api_keys` table yet. */
  constructor(path: string, options: { readOnly?: boolean } = {}) {
    this.#db = new DatabaseSync(path, options.readOnly ? { readOnly: true } : {});
    this.#db.exec('PRAGMA busy_timeout = 5000');
    const table = this.#db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'api_keys'").get();
    if (!table) {
      this.#db.close();
      throw new Error(`${path} has no api_keys table (schema v14). Run \`lens migrate\` or start the indexer once to apply it.`);
    }
  }

  #insert(name: string, key: string, scope: ApiKeyStoreScope): StoredApiKey {
    const salt = randomBytes(16).toString('hex');
    try {
      const row = this.#db
        .prepare(
          `INSERT INTO api_keys (name, prefix, salt, hash, scope, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           RETURNING id, name, prefix, salt, hash, scope, created_at, revoked_at`,
        )
        .get(name, apiKeyPrefix(key), salt, hashApiKey(key, salt), scope, new Date().toISOString()) as unknown as Row;
      return publicView(toRecord(row));
    } catch (error) {
      if (error instanceof Error && /UNIQUE/.test(error.message)) {
        throw new Error(`an active key named "${name}" already exists; revoke it first or pick another name`);
      }
      throw error;
    }
  }

  /** Generate and store a new key. The returned `key` is not kept anywhere: show it once. */
  create(name: string, scope: string): CreatedApiKey {
    assertName(name);
    assertScope(scope);
    const key = generateApiKey();
    return { key, record: this.#insert(name, key, scope) };
  }

  /**
   * Store an existing plain-text key (from `LENS_API_KEYS`) as a hash: the
   * migration path for keys that predate this table. Idempotent: a key that is
   * already stored, under any name, is left as it is.
   */
  importPlaintext(name: string, key: string, scope: string): ImportedApiKey {
    assertName(name);
    assertScope(scope);
    if (key.length < 8) throw new Error(`key "${name}" is shorter than 8 characters; generate a new one with \`lens keys create\``);
    const existing = this.findActive(key);
    if (existing) return { record: publicView(existing), created: false };
    return { record: this.#insert(name, key, scope), created: true };
  }

  /** The active record for a presented key, found through the prefix index. */
  findActive(key: string): ApiKeyRecord | undefined {
    const rows = this.#db
      .prepare('SELECT * FROM api_keys WHERE prefix = ? AND revoked_at IS NULL')
      .all(apiKeyPrefix(key)) as unknown as Row[];
    let match: ApiKeyRecord | undefined;
    for (const row of rows) {
      const record = toRecord(row);
      if (verifyApiKeyHash(key, record.salt, record.hash)) match = record;
    }
    return match;
  }

  /** Every active key with its salt and hash, for an in-memory authenticator. */
  activeRecords(): ApiKeyRecord[] {
    return (this.#db.prepare('SELECT * FROM api_keys WHERE revoked_at IS NULL ORDER BY id').all() as unknown as Row[]).map(toRecord);
  }

  /** Every key, revoked ones included, without salt or hash. */
  list(): StoredApiKey[] {
    return (this.#db.prepare('SELECT * FROM api_keys ORDER BY id').all() as unknown as Row[]).map((r) => publicView(toRecord(r)));
  }

  /** Revoke the active key with this name or prefix. Returns how many were revoked (0 or 1). */
  revoke(nameOrPrefix: string): number {
    const result = this.#db
      .prepare('UPDATE api_keys SET revoked_at = ? WHERE revoked_at IS NULL AND (name = ? OR prefix = ?)')
      .run(new Date().toISOString(), nameOrPrefix, nameOrPrefix);
    return Number(result.changes);
  }

  async close(): Promise<void> {
    if (this.#db.isOpen) this.#db.close();
  }
}
