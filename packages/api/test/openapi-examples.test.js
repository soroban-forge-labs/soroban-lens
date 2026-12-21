/**
 * #445 examples validate against their schemas, #446 every status a route
 * returns is documented, #447 Link pagination headers, #448 ?pretty=1.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { SqliteEventStore } from '@soroban-lens/store';
import { createApiServer } from '../dist/index.js';
import { resolveRef, validate } from './support/openapi-validate.js';

const spec = JSON.parse(readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'));
const fixture = JSON.parse(readFileSync(new URL('../../../fixtures/testnet-events.json', import.meta.url), 'utf8'));
const CONTRACT = fixture.events[0].contractId;
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

const operations = () =>
  Object.entries(spec.paths).flatMap(([path, item]) =>
    METHODS.filter((m) => item[m]).map((method) => ({ path, method, op: item[method] })),
  );

test('#445 every success response has an example, and each validates against its schema', () => {
  const missing = [];
  let checked = 0;
  for (const { path, method, op } of operations()) {
    for (const [status, raw] of Object.entries(op.responses)) {
      if (!status.startsWith('2')) continue;
      const response = raw.$ref ? resolveRef(spec, raw.$ref) : raw;
      for (const [type, media] of Object.entries(response.content ?? {})) {
        if (media.example === undefined) {
          missing.push(`${method.toUpperCase()} ${path} ${status} ${type}`);
          continue;
        }
        if (type.includes('json') && type !== 'application/x-ndjson' && media.schema && path !== '/openapi.json') {
          const errors = validate(spec, media.schema, media.example);
          assert.deepEqual(errors, [], `${method.toUpperCase()} ${path} ${status} example`);
          checked++;
        } else if (media.schema?.type === 'string') {
          assert.equal(typeof media.example, 'string', `${path} ${type} example is text`);
        }
      }
    }
  }
  assert.deepEqual(missing, [], 'success responses without an example');
  assert.ok(checked >= 18, `validated ${checked} JSON examples`);
});

/** Server whose every response's (route, method, status) is recorded through the metrics hook. */
async function recordingServer(options = {}) {
  const store = options.store ?? new SqliteEventStore({ path: ':memory:' });
  if (!options.store) await store.insertEvents(fixture.events);
  const seen = [];
  const metrics = { observe: (route, method, status) => seen.push({ route, method, status }), render: () => '' };
  const server = createApiServer({ ...options, store, metrics });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    seen,
    async close() {
      server.close();
      server.closeAllConnections();
      await once(server, 'close');
      if (!options.store) await store.close();
    },
  };
}

/** The spec path a metrics route label (`/contracts/{id}/events`) stands for. */
const specPathFor = (label) => {
  const shape = (p) => p.replace(/\{[^}]+\}/g, '{}');
  return Object.keys(spec.paths).find((p) => shape(p) === shape(label));
};

function undocumented(seen) {
  const problems = [];
  for (const { route, method, status } of seen) {
    const path = specPathFor(route);
    if (!path) continue; // unmatched paths (404 for an unknown URL) have no route to document
    const op = spec.paths[path][(method === 'HEAD' ? 'get' : method).toLowerCase()] ??
      // 405: the method is not documented, so check any operation on the path.
      Object.values(spec.paths[path]).find((o) => o?.responses);
    if (!op.responses[String(status)]) problems.push(`${method} ${path} -> ${status}`);
  }
  return [...new Set(problems)];
}

test('#446 contract test: every status a route returns is documented', async () => {
  const getPaths = [
    '/health', '/stats', '/status', '/contracts', `/contracts/${CONTRACT}/events`, `/contracts/${CONTRACT}/activity`,
    `/contracts/${CONTRACT}/stats`, `/contracts/${CONTRACT}/spec`, `/contracts/${CONTRACT}/topics`, '/events',
    `/events/${fixture.events[0].id}`, `/transactions/${fixture.events[0].txHash}`, `/addresses/G${'A'.repeat(55)}`,
    '/openapi.json', '/webhooks', '/graphql',
  ];
  const all = [];

  // Normal, bad parameters and wrong methods.
  let s = await recordingServer({ webhooks: { enabled: true, allowPrivateNetworks: true }, graphql: { enabled: true } });
  for (const p of getPaths) {
    await (await fetch(s.base + p)).arrayBuffer();
    await (await fetch(`${s.base}${p}${p.includes('?') ? '&' : '?'}pretty=maybe`)).arrayBuffer();
    await (await fetch(`${s.base}${p}?limit=abc`)).arrayBuffer();
    await (await fetch(s.base + p, { method: 'PUT' })).arrayBuffer();
  }
  await (await fetch(`${s.base}/webhooks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(200_000) })).arrayBuffer();
  await (await fetch(`${s.base}/events/stream?limit=abc`)).arrayBuffer();
  all.push(...s.seen);
  await s.close();

  // Keys and rate limits.
  s = await recordingServer({ apiKeys: ['k-12345678'], rateLimit: { requestsPerSecond: 0.001, burst: 1 } });
  for (const p of getPaths) await (await fetch(s.base + p)).arrayBuffer();
  all.push(...s.seen);
  await s.close();

  // A store that fails: 500 / 503.
  const broken = new Proxy(new SqliteEventStore({ path: ':memory:' }), {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (prop === 'close' || typeof value !== 'function') return typeof value === 'function' ? value.bind(target) : value;
      return async () => {
        throw new Error('disk on fire');
      };
    },
  });
  s = await recordingServer({ store: broken });
  for (const p of getPaths) await (await fetch(s.base + p)).arrayBuffer();
  all.push(...s.seen);
  await s.close();
  await broken.close();

  const statuses = new Set(all.map((r) => r.status));
  for (const expected of [200, 400, 401, 405, 413, 429]) assert.ok(statuses.has(expected), `exercised ${expected}`);
  assert.ok(statuses.has(500) || statuses.has(503), 'exercised a server-side failure');
  assert.deepEqual(undocumented(all), [], 'statuses returned but not documented in openapi.json');
});

test('#446 the contract test catches a status that is not documented', () => {
  const route = '/stats';
  const saved = spec.paths[route].get.responses['429'];
  delete spec.paths[route].get.responses['429'];
  try {
    assert.deepEqual(undocumented([{ route, method: 'GET', status: 429 }]), ['GET /stats -> 429']);
  } finally {
    spec.paths[route].get.responses['429'] = saved;
  }
});

test('#447 paginated responses carry RFC 8288 Link headers, exposed through CORS', async () => {
  const s = await recordingServer();
  try {
    const first = await fetch(`${s.base}/events?limit=3&order=asc`);
    const body = await first.json();
    const link = first.headers.get('link');
    assert.equal(link, `</events?limit=3&order=asc&cursor=${encodeURIComponent(body.nextCursor)}>; rel="next"`);
    assert.match(first.headers.get('access-control-expose-headers'), /\bLink\b/);

    const next = link.match(/<([^>]+)>; rel="next"/)[1];
    const second = await fetch(s.base + next);
    const page2 = await second.json();
    const prev = second.headers.get('link').match(/<([^>]+)>; rel="prev"/)[1];
    assert.match(prev, /direction=backward/);
    assert.match(prev, /order=asc/, 'filters carry over');
    const back = await (await fetch(s.base + prev)).json();
    assert.deepEqual(back.events.map((e) => e.id), body.events.map((e) => e.id), 'prev leads back to the first page');
    assert.notDeepEqual(page2.events.map((e) => e.id), body.events.map((e) => e.id));

    const contracts = await fetch(`${s.base}/contracts?limit=1`);
    assert.match(contracts.headers.get('link'), /^<\/contracts\?limit=1&cursor=[^>]+>; rel="next"$/);
    // The last page has no next link.
    const all = await fetch(`${s.base}/events?limit=1000`);
    assert.equal(all.headers.get('link'), null);
    // Versioned path keeps its prefix.
    assert.match((await fetch(`${s.base}/v1/events?limit=2`)).headers.get('link'), /^<\/v1\/events\?/);
  } finally {
    await s.close();
  }
});

test('#448 ?pretty=1 indents the JSON; the default is compact', async () => {
  const s = await recordingServer();
  try {
    const compact = await (await fetch(`${s.base}/stats`)).text();
    const pretty = await (await fetch(`${s.base}/stats?pretty=1`)).text();
    assert.ok(!compact.includes('\n'), 'compact by default');
    assert.match(pretty, /^\{\n {2}"/);
    assert.deepEqual(JSON.parse(pretty), JSON.parse(compact));
    assert.match(await (await fetch(`${s.base}/stats?pretty=true`)).text(), /\n {2}"/);
    assert.ok(!(await (await fetch(`${s.base}/stats?pretty=0`)).text()).includes('\n'));
    // Errors honour it too, and a bad value is a 400 naming the parameter.
    const bad = await fetch(`${s.base}/stats?pretty=yes`);
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.parameter, 'pretty');
    assert.match(await (await fetch(`${s.base}/events/nope?pretty=1`)).text(), /^\{\n/);
    // A different representation, so a different validator.
    const a = await fetch(`${s.base}/events?limit=1`);
    const b = await fetch(`${s.base}/events?limit=1&pretty=1`);
    assert.notEqual(a.headers.get('etag'), b.headers.get('etag'));
  } finally {
    await s.close();
  }
});
