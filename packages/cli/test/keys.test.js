/** #453: `lens keys` — create shows the key once, import migrates LENS_API_KEYS. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteApiKeyStore } from '@soroban-lens/store';
import { parseConfiguredKeys, runKeys } from '../dist/keys.js';

function capture() {
  const io = { stdout: '', stderr: '' };
  return { io, sink: { out: (t) => (io.stdout += t), err: (t) => (io.stderr += t) } };
}

async function tempDb(t) {
  const dir = await mkdtemp(join(tmpdir(), 'lens-cli-keys-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'lens.db');
}

test('create prints the key once on stdout; list never shows it', async (t) => {
  const db = await tempDb(t);
  const created = capture();
  assert.equal(await runKeys(db, 'create', ['dashboard'], { scope: 'read' }, created.sink), 0);
  const key = created.io.stdout.trim();
  assert.match(key, /^lens_/);
  assert.match(created.io.stderr, /only time the key is shown/);

  const listed = capture();
  assert.equal(await runKeys(db, 'list', [], { json: true }, listed.sink), 0);
  const rows = JSON.parse(listed.io.stdout);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'dashboard');
  assert.equal(rows[0].prefix, key.slice(0, 12));
  assert.ok(!listed.io.stdout.includes(key), 'list output does not contain the key');
  assert.ok(!(await readFile(db)).includes(Buffer.from(key)), 'database file does not contain the key');

  assert.equal(await runKeys(db, 'revoke', ['dashboard'], {}, capture().sink), 0);
  assert.equal(await runKeys(db, 'revoke', ['dashboard'], {}, capture().sink), 1, 'nothing left to revoke');
  assert.equal(await runKeys(db, 'create', [], {}, capture().sink), 2);
  assert.equal(await runKeys(db, 'bogus', [], {}, capture().sink), 2);
});

test('import hashes every LENS_API_KEYS entry and is idempotent', async (t) => {
  const db = await tempDb(t);
  const env = { LENS_API_KEYS: 'plain-legacy-key-1, ops:ops-secret-key:admin, dash:dash-secret-key:read' };
  const first = capture();
  assert.equal(await runKeys(db, 'import', [], { env }, first.sink), 0);
  assert.equal((first.io.stderr.match(/stored:/g) ?? []).length, 3);
  const again = capture();
  assert.equal(await runKeys(db, 'import', [], { env }, again.sink), 0);
  assert.equal((again.io.stderr.match(/already stored/g) ?? []).length, 3);

  const store = new SqliteApiKeyStore(db, { readOnly: true });
  try {
    assert.equal(store.list().length, 3);
    assert.equal(store.findActive('ops-secret-key')?.scope, 'admin');
    assert.equal(store.findActive('dash-secret-key')?.scope, 'read');
    assert.equal(store.findActive('plain-legacy-key-1')?.name, 'legacy');
  } finally {
    await store.close();
  }
  for (const secret of ['plain-legacy-key-1', 'ops-secret-key', 'dash-secret-key']) {
    assert.ok(!(await readFile(db)).includes(Buffer.from(secret)), `${secret} is not stored in plain text`);
  }
});

test('parseConfiguredKeys matches the API format and names unnamed keys uniquely', () => {
  assert.deepEqual(parseConfiguredKeys('a-key-111, b-key-222 ,ci:k:read,'), [
    { name: 'legacy', key: 'a-key-111', scope: 'admin' },
    { name: 'legacy-2', key: 'b-key-222', scope: 'admin' },
    { name: 'ci', key: 'k', scope: 'read' },
  ]);
});
