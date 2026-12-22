/**
 * #453 hashed keys, #454 admin allowlist, #455 trusted proxies, #456 tracing.
 */
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteApiKeyStore, SqliteEventStore } from '@soroban-lens/store';
import {
  CidrList,
  createApiServer,
  resolveClientIp,
  traceStore,
  tracingRequested,
} from '../dist/index.js';

async function withServer(options, run) {
  const store = options.store ?? new SqliteEventStore({ path: ':memory:' });
  const server = createApiServer({ store, ...options, store });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(base);
  } finally {
    server.close();
    await once(server, 'close');
    if (!options.store) await store.close();
  }
}

const fakeReq = (peer, xff) => ({ socket: { remoteAddress: peer }, headers: xff === undefined ? {} : { 'x-forwarded-for': xff } });

describe('#455 trusted proxies', () => {
  const proxies = new CidrList(['10.0.0.0/8', '::1']);

  test('without trusted proxies X-Forwarded-For is ignored', () => {
    assert.equal(resolveClientIp(fakeReq('203.0.113.9', '1.2.3.4'), undefined), '203.0.113.9');
  });

  test('a peer that is not a trusted proxy cannot set its address', () => {
    assert.equal(resolveClientIp(fakeReq('203.0.113.9', '1.2.3.4'), proxies), '203.0.113.9');
  });

  test('from a trusted proxy the client is the last untrusted hop, read right to left', () => {
    assert.equal(resolveClientIp(fakeReq('10.0.0.2', '198.51.100.7'), proxies), '198.51.100.7');
    // A client that sends its own X-Forwarded-For only prepends to the chain:
    // the proxy appends the real address, which is what is used.
    assert.equal(resolveClientIp(fakeReq('10.0.0.2', '6.6.6.6, 198.51.100.7'), proxies), '198.51.100.7');
    // Two proxies in a row (load balancer -> nginx -> api).
    assert.equal(resolveClientIp(fakeReq('10.0.0.2', '198.51.100.7, 10.0.0.9'), proxies), '198.51.100.7');
    // IPv4-mapped peer from a dual-stack socket.
    assert.equal(resolveClientIp(fakeReq('::ffff:10.0.0.2', '198.51.100.7'), proxies), '198.51.100.7');
    // No header: the proxy itself.
    assert.equal(resolveClientIp(fakeReq('10.0.0.2'), proxies), '10.0.0.2');
    // Garbage in the chain stops the walk at the last vouched-for hop.
    assert.equal(resolveClientIp(fakeReq('10.0.0.2', 'not-an-ip, 10.0.0.5'), proxies), '10.0.0.5');
  });

  test('legacy trustProxy=true keeps its old leftmost behaviour', () => {
    assert.equal(resolveClientIp(fakeReq('203.0.113.9', '1.2.3.4, 5.6.7.8'), 'all'), '1.2.3.4');
  });

  test('CidrList parses IPs, CIDRs and aliases and rejects junk', () => {
    const list = CidrList.parse('loopback, 192.168.1.0/24 fd00::/8');
    assert.ok(list.has('127.0.0.5'));
    assert.ok(list.has('::1'));
    assert.ok(list.has('192.168.1.200'));
    assert.ok(!list.has('192.168.2.1'));
    assert.ok(list.has('fd12::1'));
    assert.ok(!list.has('garbage'));
    for (const bad of ['10.0.0.0/33', 'example.com', '10.0.0.0/8/1', '::1/abc']) {
      assert.throws(() => CidrList.parse(bad), /not an IP address/, bad);
    }
  });

  test('rate limiter buckets per forwarded client only behind a trusted proxy', async () => {
    const hit = (base, xff) => fetch(`${base}/contracts`, { headers: { 'x-forwarded-for': xff } }).then((r) => r.status);
    // Trusted: each forwarded client gets its own bucket of 1.
    await withServer({ rateLimit: { requestsPerSecond: 0.001, burst: 1 }, trustedProxies: ['127.0.0.1'] }, async (base) => {
      assert.equal(await hit(base, '198.51.100.1'), 200);
      assert.equal(await hit(base, '198.51.100.2'), 200);
      assert.equal(await hit(base, '198.51.100.1'), 429);
    });
    // Not trusted (the peer, 127.0.0.1, is not in the list): the header is
    // ignored and rotating it does not buy a fresh bucket.
    await withServer({ rateLimit: { requestsPerSecond: 0.001, burst: 1 }, trustedProxies: ['10.0.0.0/8'] }, async (base) => {
      assert.equal(await hit(base, '198.51.100.1'), 200);
      assert.equal(await hit(base, '198.51.100.2'), 429);
    });
    // No setting at all: same.
    await withServer({ rateLimit: { requestsPerSecond: 0.001, burst: 1 } }, async (base) => {
      assert.equal(await hit(base, '198.51.100.1'), 200);
      assert.equal(await hit(base, '198.51.100.2'), 429);
    });
  });
});

describe('#454 admin allowlist', () => {
  const webhooks = { enabled: true, allowPrivateNetworks: true };

  test('admin routes refuse clients outside the allowlist with 403', async () => {
    await withServer({ webhooks, adminAllowlist: ['10.0.0.0/8'] }, async (base) => {
      const res = await fetch(`${base}/webhooks`);
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.error.code, 'forbidden');
      // Data routes are unaffected.
      assert.equal((await fetch(`${base}/contracts`)).status, 200);
      // So are paths under /admin/ that do not exist yet: 403, not 404, so the
      // allowlist gives nothing away about them either.
      assert.equal((await fetch(`${base}/admin/anything`)).status, 403);
    });
  });

  test('clients inside the allowlist reach admin routes', async () => {
    await withServer({ webhooks, adminAllowlist: ['loopback'] }, async (base) => {
      assert.equal((await fetch(`${base}/webhooks`)).status, 200);
    });
  });

  test('a forwarded address counts only through a trusted proxy', async () => {
    const opts = { webhooks, adminAllowlist: ['10.0.0.0/8'] };
    const fromOffice = { headers: { 'x-forwarded-for': '10.1.2.3' } };
    await withServer({ ...opts, trustedProxies: ['127.0.0.1'] }, async (base) => {
      assert.equal((await fetch(`${base}/webhooks`, fromOffice)).status, 200);
    });
    await withServer(opts, async (base) => {
      assert.equal((await fetch(`${base}/webhooks`, fromOffice)).status, 403, 'a spoofed header does not pass');
    });
  });

  test('admin routes need an admin-scoped key; read keys get 403', async () => {
    await withServer({ webhooks, apiKeys: ['ops:admin-secret-1:admin', 'dash:read-secret-1:read'] }, async (base) => {
      const as = (key) => fetch(`${base}/webhooks`, { headers: { 'x-api-key': key } }).then((r) => r.status);
      assert.equal(await as('admin-secret-1'), 200);
      assert.equal(await as('read-secret-1'), 403);
      assert.equal(await fetch(`${base}/contracts`, { headers: { 'x-api-key': 'read-secret-1' } }).then((r) => r.status), 200);
    });
  });

  test('a bad entry fails at startup', () => {
    assert.throws(() => createApiServer({ store: {}, adminAllowlist: ['10.0.0.0/40'] }), /not an IP address/);
  });
});

describe('#453 hashed keys in the API', () => {
  async function keyDb(t) {
    const dir = await mkdtemp(join(tmpdir(), 'lens-api-keys-'));
    const path = join(dir, 'lens.db');
    const store = new SqliteEventStore({ path });
    const keys = new SqliteApiKeyStore(path);
    t.after(async () => {
      await keys.close();
      await store.close();
      await rm(dir, { recursive: true, force: true });
    });
    return { store, keys };
  }

  test('a key stored hashed authenticates; revoking it takes effect on refresh', async (t) => {
    const { store, keys } = await keyDb(t);
    const { key } = keys.create('dashboard', 'read');
    const admin = keys.create('ops', 'admin');
    await withServer(
      { store, loadStoredApiKeys: () => keys.activeRecords(), storedApiKeysRefreshMs: 50, webhooks: { enabled: true } },
      async (base) => {
        const get = (k, path = '/contracts') => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${k}` } }).then((r) => r.status);
        assert.equal(await get(key), 200);
        assert.equal(await fetch(`${base}/contracts`).then((r) => r.status), 401, 'stored keys alone turn auth on');
        assert.equal(await get(`${key}x`), 401);
        assert.equal(await get(key, '/webhooks'), 403, 'read scope from the table is enforced');
        assert.equal(await get(admin.key, '/webhooks'), 200);
        keys.revoke('dashboard');
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(await get(key), 401, 'revoked without a restart');
      },
    );
  });

  test('stored and LENS_API_KEYS keys work side by side', async (t) => {
    const { store, keys } = await keyDb(t);
    const { key } = keys.create('new', 'read');
    await withServer({ store, apiKeys: ['old-plain-key'], storedApiKeys: keys.activeRecords() }, async (base) => {
      for (const k of [key, 'old-plain-key']) {
        assert.equal(await fetch(`${base}/contracts`, { headers: { 'x-api-key': k } }).then((r) => r.status), 200);
      }
    });
  });

  test('lookup stays fast with many stored keys', async (t) => {
    const { keys } = await keyDb(t);
    let last;
    for (let i = 0; i < 2000; i++) last = keys.create(`k${i}`, 'read');
    const { ApiKeyAuthenticator } = await import('../dist/auth.js');
    const auth = new ApiKeyAuthenticator([], keys.activeRecords());
    const req = { headers: { 'x-api-key': last.key } };
    const started = performance.now();
    for (let i = 0; i < 1000; i++) assert.equal(auth.keyName(req), `k1999`);
    // One hash per lookup (prefix bucket), not 2000: well under 1 ms each.
    assert.ok(performance.now() - started < 1000, `1000 lookups among 2000 keys took ${performance.now() - started}ms`);
  });
});

describe('#456 tracing', () => {
  test('off unless the standard OTel variables ask for it', () => {
    assert.equal(tracingRequested({}), false);
    assert.equal(tracingRequested({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://jaeger:4318' }), true);
    assert.equal(tracingRequested({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://jaeger:4318/v1/traces' }), true);
    assert.equal(tracingRequested({ OTEL_TRACES_EXPORTER: 'otlp' }), true);
    assert.equal(tracingRequested({ OTEL_TRACES_EXPORTER: 'none', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x' }), false);
    assert.equal(tracingRequested({ OTEL_SDK_DISABLED: 'true', OTEL_TRACES_EXPORTER: 'otlp' }), false);
  });

  /** A tracer that records spans, with parentage through AsyncLocalStorage like the OTel SDK. */
  async function recordingTracer() {
    const { AsyncLocalStorage } = await import('node:async_hooks');
    const als = new AsyncLocalStorage();
    const spans = [];
    let id = 0;
    return {
      spans,
      tracer: {
        span(name, attributes, fn, carrier) {
          const span = { id: ++id, name, attributes: { ...attributes }, parent: als.getStore()?.id, server: Boolean(carrier), traceparent: carrier?.traceparent };
          spans.push(span);
          const handle = { setAttribute: (k, v) => (span.attributes[k] = v), updateName: (n) => (span.name = n) };
          return als.run(span, async () => {
            try {
              return await fn(handle);
            } finally {
              span.ended = true;
            }
          });
        },
      },
    };
  }

  test('a request gets a server span named by route, with store queries as children', async () => {
    const { spans, tracer } = await recordingTracer();
    await withServer({ tracer }, async (base) => {
      const res = await fetch(`${base}/contracts?limit=5`, {
        headers: { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' },
      });
      assert.equal(res.status, 200);
      await res.text();
    });
    const server = spans.find((s) => s.server);
    assert.ok(server, 'server span recorded');
    assert.equal(server.name, 'GET /contracts');
    assert.equal(server.attributes['http.route'], '/contracts');
    assert.equal(server.attributes['http.response.status_code'], 200);
    assert.equal(server.traceparent, '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01', 'incoming context passed on');
    const children = spans.filter((s) => s.parent === server.id);
    assert.ok(children.length > 0, 'store spans are children of the request span');
    assert.ok(children.every((s) => s.name.startsWith('store.') && s.attributes['db.system.name'] === 'sqlite'));
    assert.ok(spans.every((s) => s.ended), 'every span ended');
  });

  test('with no tracer the store is not wrapped (no overhead)', async () => {
    const store = new SqliteEventStore({ path: ':memory:' });
    let wrappedCalls = 0;
    const tracer = { span: (_n, _a, fn) => (wrappedCalls++, fn({ setAttribute() {}, updateName() {} })) };
    const traced = traceStore(store, tracer);
    await traced.listContracts({ limit: 1 });
    assert.equal(wrappedCalls, 1);
    await withServer({ store }, async (base) => {
      assert.equal((await fetch(`${base}/contracts`)).status, 200);
    });
    assert.equal(wrappedCalls, 1, 'the server without a tracer never touched it');
    await store.close();
  });

  test('store errors propagate through the span unchanged', async () => {
    const boom = new Error('boom');
    const store = { async getEvent() { throw boom; }, close() {} };
    const seen = [];
    const tracer = { span: async (name, _a, fn) => { try { return await fn({ setAttribute() {}, updateName() {} }); } catch (e) { seen.push(name); throw e; } } };
    await assert.rejects(traceStore(store, tracer).getEvent('x'), (e) => e === boom);
    assert.deepEqual(seen, ['store.getEvent']);
  });
});
