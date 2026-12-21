import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { SqliteAdminAuditLog, SqliteEventStore } from '@soroban-lens/store';
import { ApiKeyAuthenticator, createApiServer, DEFAULT_MAX_BODY_BYTES } from '../dist/index.js';
import { assertConforms } from './support/openapi-validate.js';

const spec = JSON.parse(readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'));
const fixture = JSON.parse(readFileSync(new URL('../../../fixtures/testnet-events.json', import.meta.url), 'utf8'));
const SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse('2026-12-20T00:00:00Z');

async function withServer(options, run, { seed = true } = {}) {
  const store = options.store ?? new SqliteEventStore({ path: ':memory:' });
  if (seed && !options.store) await store.insertEvents(fixture.events);
  const server = createApiServer({ ...options, store });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { key, body, headers = {} } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(key ? { 'x-api-key': key } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { res, text, body: json };
  };
  try {
    await run({ base, call, store });
  } finally {
    server.close();
    await once(server, 'close');
    if (!options.store) await store.close();
  }
}

// ── #452 API key expiry ──────────────────────────────────────────────────────

test('a key works until its expiry, then is refused with a clear 401 (fake clock)', async () => {
  let now = T0;
  const options = {
    apiKeys: ['ci:ci-secret:read:2026-12-25', 'ops:ops-secret:admin:2027-03-01T12:00:00Z', 'forever:f-secret:read'],
    apiKeyOptions: { now: () => now },
  };
  await withServer(options, async ({ call }) => {
    assert.equal((await call('GET', '/events?limit=1', { key: 'ci-secret' })).res.status, 200);

    now = Date.parse('2026-12-24T23:59:59Z');
    assert.equal((await call('GET', '/events?limit=1', { key: 'ci-secret' })).res.status, 200, 'one second before');

    now = Date.parse('2026-12-25T00:00:00Z');
    const expired = await call('GET', '/events?limit=1', { key: 'ci-secret' });
    assert.equal(expired.res.status, 401);
    assert.match(expired.res.headers.get('www-authenticate'), /Bearer/);
    assert.equal(expired.body.error.code, 'unauthorized');
    assert.equal(expired.body.error.message, 'The API key "ci" expired at 2026-12-25T00:00:00.000Z. Ask an administrator for a new key.');

    // Other keys are unaffected; a wrong key still gets the generic message.
    assert.equal((await call('GET', '/events?limit=1', { key: 'f-secret' })).res.status, 200);
    assert.equal((await call('GET', '/events?limit=1', { key: 'nope' })).body.error.message, 'The API key is not valid.');
  });
});

test('GET /admin/keys shows each key with its expiry, and filters soon-to-expire keys', async () => {
  const now = T0;
  const options = {
    apiKeys: [
      'ops:ops-secret:admin',
      'ci:ci-secret:read:2026-12-27',
      'old:old-secret:read:2026-12-01',
      'partner:p-secret:read:2027-06-01T00:00:00Z',
    ],
    apiKeyOptions: { now: () => now, expiryWarningMs: 14 * DAY },
  };
  await withServer(options, async ({ call }) => {
    const { res, body, text } = await call('GET', '/admin/keys', { key: 'ops-secret' });
    assert.equal(res.status, 200);
    assertConforms(spec, { path: '/admin/keys', status: 200, contentType: 'application/json', body });
    assert.ok(!text.includes('secret'), 'key material never appears');
    assert.deepEqual(body.keys, [
      { name: 'old', scope: 'read', expiresAt: '2026-12-01T00:00:00.000Z', expired: true, expiringSoon: false, expiresInSeconds: -19 * 86400 },
      { name: 'ci', scope: 'read', expiresAt: '2026-12-27T00:00:00.000Z', expired: false, expiringSoon: true, expiresInSeconds: 7 * 86400 },
      { name: 'partner', scope: 'read', expiresAt: '2027-06-01T00:00:00.000Z', expired: false, expiringSoon: false, expiresInSeconds: 163 * 86400 },
      { name: 'ops', scope: 'admin', expiresAt: null, expired: false, expiringSoon: false, expiresInSeconds: null },
    ]);

    const soon = await call('GET', '/admin/keys?expiringWithinDays=30', { key: 'ops-secret' });
    assert.deepEqual(soon.body.keys.map((k) => k.name), ['ci']);
    const wider = await call('GET', '/admin/keys?expiringWithinDays=365', { key: 'ops-secret' });
    assert.deepEqual(wider.body.keys.map((k) => k.name), ['ci', 'partner']);
    assert.equal((await call('GET', '/admin/keys?expiringWithinDays=-1', { key: 'ops-secret' })).res.status, 400);

    const forbidden = await call('GET', '/admin/keys', { key: 'ci-secret' });
    assert.equal(forbidden.res.status, 403);
    assertConforms(spec, { path: '/admin/keys', status: 403, contentType: 'application/json', body: forbidden.body });
    assert.equal((await call('GET', '/admin/keys')).res.status, 401);
  });
});

test('admin routes do not exist without API keys', async () => {
  await withServer({}, async ({ call }) => {
    assert.equal((await call('GET', '/admin/keys')).res.status, 404);
    assert.equal((await call('GET', '/admin/audit-log')).res.status, 404);
  });
});

test('an unreadable expiry fails at startup instead of silently never expiring', () => {
  assert.throws(() => new ApiKeyAuthenticator(['ci:secret:read:next-tuesday']), /unreadable expiry "next-tuesday"/);
  assert.throws(() => new ApiKeyAuthenticator(['ci:secret:read:2026-13-45']), /unreadable expiry/);
  // Legacy entries keep working.
  assert.equal(new ApiKeyAuthenticator(['plain-key', 'a:b:admin']).list().length, 2);
});

// ── #451 audit log ───────────────────────────────────────────────────────────

const WEBHOOKS = { enabled: true, allowPrivateNetworks: true };

test('creating and deleting a webhook is recorded with key name, action, target, time and request id', async () => {
  const options = { apiKeys: ['ops:ops-secret:admin', 'reader:r-secret:read'], webhooks: WEBHOOKS };
  await withServer(options, async ({ call }) => {
    const before = Date.now();
    const created = await call('POST', '/webhooks', {
      key: 'ops-secret',
      body: { url: 'http://127.0.0.1:9/hook', filter: { contractId: SAC } },
      headers: { 'x-request-id': 'req-create-1' },
    });
    assert.equal(created.res.status, 201);
    const id = created.body.id;
    assert.equal((await call('DELETE', `/webhooks/${id}`, { key: 'ops-secret' })).res.status, 200);

    const log = await call('GET', '/admin/audit-log', { key: 'ops-secret' });
    assert.equal(log.res.status, 200);
    assertConforms(spec, { path: '/admin/audit-log', status: 200, contentType: 'application/json', body: log.body });
    const [del, add] = log.body.entries;
    assert.deepEqual(
      { keyName: add.keyName, action: add.action, target: add.target, requestId: add.requestId },
      { keyName: 'ops', action: 'webhook.create', target: id, requestId: 'req-create-1' },
    );
    assert.deepEqual({ keyName: del.keyName, action: del.action, target: del.target }, { keyName: 'ops', action: 'webhook.delete', target: id });
    assert.ok(Date.parse(add.at) >= before - 1000 && Date.parse(add.at) <= Date.now() + 1000);
    assert.ok(del.id > add.id);
    assert.equal(log.body.nextCursor, null);

    // A failed action (unknown webhook) leaves no entry; reads leave none either.
    await call('DELETE', '/webhooks/00000000-0000-4000-8000-000000000000', { key: 'ops-secret' });
    await call('GET', '/webhooks', { key: 'ops-secret' });
    assert.equal((await call('GET', '/admin/audit-log', { key: 'ops-secret' })).body.entries.length, 2);

    // Only admins may read it.
    assert.equal((await call('GET', '/admin/audit-log', { key: 'r-secret' })).res.status, 403);
  });
});

test('GET /admin/audit-log pages with before and filters by action', async () => {
  const options = { apiKeys: ['ops:ops-secret:admin'], webhooks: WEBHOOKS };
  await withServer(options, async ({ call }) => {
    for (let i = 0; i < 3; i++) {
      const { body } = await call('POST', '/webhooks', { key: 'ops-secret', body: { url: `http://127.0.0.1:9/h${i}` } });
      await call('DELETE', `/webhooks/${body.id}`, { key: 'ops-secret' });
    }
    const page1 = (await call('GET', '/admin/audit-log?limit=4', { key: 'ops-secret' })).body;
    assert.equal(page1.entries.length, 4);
    const page2 = (await call('GET', `/admin/audit-log?limit=4&before=${page1.nextCursor}`, { key: 'ops-secret' })).body;
    assert.equal(page2.entries.length, 2);
    assert.equal(page2.nextCursor, null);
    const ids = [...page1.entries, ...page2.entries].map((e) => e.id);
    assert.deepEqual(ids, [...ids].sort((a, b) => b - a), 'newest first, no overlap');
    assert.equal(new Set(ids).size, 6);
    const deletes = (await call('GET', '/admin/audit-log?action=webhook.delete', { key: 'ops-secret' })).body.entries;
    assert.equal(deletes.length, 3);
    assert.ok(deletes.every((e) => e.action === 'webhook.delete'));
    assert.equal((await call('GET', '/admin/audit-log?limit=0', { key: 'ops-secret' })).res.status, 400);
    assert.equal((await call('GET', '/admin/audit-log?before=x', { key: 'ops-secret' })).res.status, 400);
  });
});

test('with SqliteAdminAuditLog the entries are stored in the database', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-admin-'));
  const path = join(dir, 'lens.db');
  try {
    // As in production: the indexer migrates, the API opens the store read-only
    // and the audit log beside it.
    await new SqliteEventStore({ path }).close();
    const store = new SqliteEventStore({ path, readOnly: true });
    const auditLog = new SqliteAdminAuditLog(path);
    await withServer({ store, auditLog, apiKeys: ['ops:ops-secret:admin'], webhooks: WEBHOOKS }, async ({ call }) => {
      const { body } = await call('POST', '/webhooks', { key: 'ops-secret', body: { url: 'http://127.0.0.1:9/hook' } });
      await call('DELETE', `/webhooks/${body.id}`, { key: 'ops-secret' });
    });
    await auditLog.close();
    await store.close();

    const db = new DatabaseSync(path);
    const rows = db.prepare('SELECT key_name, action FROM admin_audit_log ORDER BY id').all();
    db.close();
    assert.deepEqual(rows.map((r) => ({ ...r })), [
      { key_name: 'ops', action: 'webhook.create' },
      { key_name: 'ops', action: 'webhook.delete' },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ── #450 request body size limit ─────────────────────────────────────────────

/** POST without fetch's buffering, so the body can be chunked (no Content-Length). */
function rawPost(base, path, chunks, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : undefined }));
    });
    req.on('error', (error) => (error.code === 'ECONNRESET' || error.code === 'EPIPE' ? undefined : reject(error)));
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

test('POST bodies above maxBodyBytes get 413, at the configured limit', async () => {
  const options = { graphql: { enabled: true, maxQueryLength: 1_000_000 }, webhooks: WEBHOOKS, maxBodyBytes: 1024 };
  await withServer(options, async ({ base, call }) => {
    const pad = (n) => JSON.stringify({ query: `{ events(limit: 1) { total } } #${'x'.repeat(n)}` });
    const small = await call('POST', '/graphql', { body: pad(100) });
    assert.equal(small.res.status, 200);

    const big = await call('POST', '/graphql', { body: pad(2000) });
    assert.equal(big.res.status, 413);
    assert.equal(big.body.error.code, 'payload_too_large');
    assert.match(big.body.error.message, /at most 1024 bytes \(LENS_MAX_BODY_BYTES\)/);
    assertConforms(spec, { path: '/graphql', method: 'post', status: 413, contentType: 'application/json', body: big.body });

    const hook = await call('POST', '/webhooks', { body: { url: 'http://127.0.0.1:9/hook', pad: 'x'.repeat(2000) } });
    assert.equal(hook.res.status, 413);

    // Chunked, with no Content-Length: counted as it streams in.
    const chunked = await rawPost(base, '/graphql', ['{"query":"{ events { total } }", "pad":"', 'y'.repeat(800), 'y'.repeat(800), '"}']);
    assert.equal(chunked.status, 413);
  });
});

test('the default body limit is 100 KiB', async () => {
  assert.equal(DEFAULT_MAX_BODY_BYTES, 100 * 1024);
  await withServer({ graphql: { enabled: true, maxQueryLength: 1_000_000 } }, async ({ call }) => {
    const under = JSON.stringify({ query: `{ events(limit: 1) { total } } #${'x'.repeat(100 * 1024 - 200)}` });
    assert.equal((await call('POST', '/graphql', { body: under })).res.status, 200);
    const over = JSON.stringify({ query: `{ events(limit: 1) { total } } #${'x'.repeat(100 * 1024 + 10)}` });
    assert.equal((await call('POST', '/graphql', { body: over })).res.status, 413);
  });
});

// ── #449 Accept: text/csv on /events ─────────────────────────────────────────

test('Accept: text/csv on /events gives exactly the export path\'s CSV', async () => {
  await withServer({}, async ({ call }) => {
    const negotiated = await call('GET', `/events?contractId=${SAC}`, { headers: { accept: 'text/csv' } });
    const explicit = await call('GET', `/events?contractId=${SAC}&format=csv`);
    const perContract = await call('GET', `/contracts/${SAC}/events?format=csv`);
    assert.equal(negotiated.res.status, 200);
    assert.match(negotiated.res.headers.get('content-type'), /^text\/csv/);
    assert.match(negotiated.res.headers.get('vary'), /Accept/);
    assert.equal(negotiated.text, explicit.text, 'same bytes as ?format=csv');
    assert.equal(negotiated.text, perContract.text, 'same serializer as the per-contract export');
    const rows = negotiated.text.trim().split('\r\n');
    assert.equal(rows.length - 1, fixture.events.filter((e) => e.contractId === SAC).length);

    const json = await call('GET', `/events?contractId=${SAC}`, { headers: { accept: 'application/json' } });
    assert.match(json.res.headers.get('content-type'), /^application\/json/);
  });
});

test('/events documents Accept: text/csv in openapi.json', () => {
  const op = spec.paths['/events'].get;
  assert.ok(op.responses['200'].content['text/csv'], 'text/csv response documented');
  assert.match(op.description, /Accept: text\/csv/);
});
