/**
 * #453: API keys stored as a salted hash plus a short prefix.
 *
 * The migration test checks v14 creates the table and its prefix index and
 * rolls back cleanly; the store tests check that no key material is written,
 * that a key is found through the prefix index (one probe, not a scan), and
 * that importing the old plain-text keys is idempotent.
 */
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MIGRATIONS,
  SqliteApiKeyStore,
  SqliteEventStore,
  apiKeyPrefix,
  generateApiKey,
  hashApiKey,
  verifyApiKeyHash,
} from '../dist/index.js';

const open = new Set();
/** A key store closed before its directory is removed (Windows will not unlink an open file). */
function keyStore(path, options) {
  const store = new SqliteApiKeyStore(path, options);
  open.add(store);
  return store;
}

async function migratedDb(t) {
  const dir = await mkdtemp(join(tmpdir(), 'lens-keys-'));
  t.after(async () => {
    for (const store of open) await store.close();
    open.clear();
    await rm(dir, { recursive: true, force: true });
  });
  const path = join(dir, 'lens.db');
  await new SqliteEventStore({ path }).close();
  return path;
}

test('migration v14 creates api_keys with a prefix index and rolls back', async (t) => {
  const path = await migratedDb(t);
  const migration = MIGRATIONS.find((m) => m.name === 'hashed-api-keys');
  assert.ok(migration, 'hashed-api-keys migration exists');
  assert.equal(migration.version, 14);

  const db = new DatabaseSync(path);
  const columns = db.prepare('PRAGMA table_info(api_keys)').all().map((c) => c.name);
  assert.deepEqual(columns, ['id', 'name', 'prefix', 'salt', 'hash', 'scope', 'created_at', 'revoked_at']);
  assert.ok(!columns.includes('key'), 'no column holds the key');
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'api_keys'").all().map((r) => r.name);
  assert.ok(indexes.includes('idx_api_keys_prefix'));
  db.close();

  const store = new SqliteEventStore({ path });
  const rolledBack = await store.migrateDown(13);
  await store.close();
  assert.ok(rolledBack.includes(14));
  const after = new DatabaseSync(path);
  assert.equal(after.prepare("SELECT 1 FROM sqlite_master WHERE name = 'api_keys'").get(), undefined);
  after.close();
});

test('migration applies over an existing v12 database (keys added after upgrade)', async (t) => {
  const path = await migratedDb(t);
  const store = new SqliteEventStore({ path });
  await store.migrateDown(12);
  await store.close();
  // Reopening runs pending migrations, as the indexer and `lens doctor --fix` do.
  await new SqliteEventStore({ path }).close();
  const keys = keyStore(path);
  assert.equal(keys.create('ops', 'admin').record.scope, 'admin');
});

test('create returns the key once and stores only salt, hash and prefix', async (t) => {
  const path = await migratedDb(t);
  const keys = keyStore(path);
  const { key, record } = keys.create('dashboard', 'read');
  assert.match(key, /^lens_[A-Za-z0-9_-]{32}$/);
  assert.equal(record.prefix, apiKeyPrefix(key));
  assert.equal(record.prefix.length, 12);
  assert.ok(!('hash' in record) && !('salt' in record), 'the public view carries no hash or salt');

  const raw = new DatabaseSync(path);
  const row = raw.prepare('SELECT * FROM api_keys').get();
  raw.close();
  assert.notEqual(row.hash, key);
  assert.ok(!Object.values(row).includes(key), 'the key appears in no column');
  // And not anywhere in the file either.
  assert.ok(!(await readFile(path)).includes(Buffer.from(key)), 'the key is not in the database file');

  assert.equal(keys.findActive(key)?.name, 'dashboard');
  assert.equal(keys.findActive(`${key}x`), undefined);
  assert.equal(keys.findActive('lens_nope'), undefined);
});

test('lookup goes through the prefix index, not a table scan', async (t) => {
  const path = await migratedDb(t);
  const keys = keyStore(path);
  let last;
  for (let i = 0; i < 500; i++) last = keys.create(`k${i}`, 'read');
  const db = new DatabaseSync(path);
  const plan = db
    .prepare('EXPLAIN QUERY PLAN SELECT * FROM api_keys WHERE prefix = ? AND revoked_at IS NULL')
    .all('lens_abcdefg')
    .map((r) => r.detail)
    .join(' ');
  db.close();
  assert.match(plan, /USING INDEX idx_api_keys_prefix/);
  const started = performance.now();
  for (let i = 0; i < 200; i++) assert.ok(keys.findActive(last.key));
  assert.ok(performance.now() - started < 1000, '200 lookups among 500 keys well under a second');
});

test('revoke by name or prefix; an active name is unique', async (t) => {
  const path = await migratedDb(t);
  const keys = keyStore(path);
  const a = keys.create('ci', 'read');
  assert.throws(() => keys.create('ci', 'read'), /already exists/);
  assert.equal(keys.revoke('ci'), 1);
  assert.equal(keys.findActive(a.key), undefined);
  const b = keys.create('ci', 'admin'); // the name is free again
  assert.equal(keys.revoke(b.record.prefix), 1);
  assert.equal(keys.activeRecords().length, 0);
  assert.equal(keys.list().length, 2, 'revoked keys stay listed');
  assert.throws(() => keys.create('bad name', 'read'), /key name/);
  assert.throws(() => keys.create('x', 'owner'), /scope/);
});

test('importPlaintext migrates existing keys and is idempotent', async (t) => {
  const path = await migratedDb(t);
  const keys = keyStore(path);
  const first = keys.importPlaintext('legacy', 'an-old-plain-text-key', 'admin');
  assert.equal(first.created, true);
  const again = keys.importPlaintext('legacy-renamed', 'an-old-plain-text-key', 'admin');
  assert.equal(again.created, false, 're-running the import stores nothing new');
  assert.equal(keys.list().length, 1);
  assert.equal(keys.findActive('an-old-plain-text-key')?.scope, 'admin');
  assert.throws(() => keys.importPlaintext('short', 'abc', 'read'), /shorter than 8/);
});

test('refuses a database without the table, naming the fix', async (t) => {
  const path = await migratedDb(t);
  const store = new SqliteEventStore({ path });
  await store.migrateDown(13);
  await store.close();
  assert.throws(() => new SqliteApiKeyStore(path, { readOnly: true }), /schema v14.*lens migrate/);
});

test('hash helpers: salted, constant-time verify', () => {
  const key = generateApiKey();
  assert.notEqual(hashApiKey(key, 'a'), hashApiKey(key, 'b'), 'salt changes the hash');
  assert.equal(verifyApiKeyHash(key, 'a', hashApiKey(key, 'a')), true);
  assert.equal(verifyApiKeyHash(`${key}!`, 'a', hashApiKey(key, 'a')), false);
});
