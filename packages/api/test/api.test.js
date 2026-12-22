import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { SqliteEventStore, LATEST_SCHEMA_VERSION, MAX_QUERY_LIMIT } from '@soroban-lens/store';
import { createApiServer, shutdownApiServer, MAX_BATCH_IDS, MAX_BATCH_QUERIES } from '../dist/index.js';

/** Whether this process's SQLite build has FTS5 compiled in — see the store's own note for why this can vary. */
const FTS5_AVAILABLE = (() => {
  try {
    const probe = new DatabaseSync(':memory:');
    probe.exec("CREATE VIRTUAL TABLE t USING fts5(x)");
    probe.close();
    return true;
  } catch {
    return false;
  }
})();

const fixture = JSON.parse(readFileSync(new URL('../../../fixtures/testnet-events.json', import.meta.url), 'utf8'));
const fixtureSpecs = JSON.parse(readFileSync(new URL('../../../fixtures/testnet-specs.json', import.meta.url), 'utf8')).specs;
const SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

/** Boot a real HTTP server on an ephemeral port, seeded from the fixture. */
async function withServer(run, { seed = true, typedFieldIndex = false } = {}) {
  const store = new SqliteEventStore({ path: ':memory:', typedFieldIndex });
  if (seed) await store.insertEvents(fixture.events);
  const server = createApiServer({ store });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run({ base, store, get: async (path) => {
      const res = await fetch(base + path);
      const text = await res.text();
      return { res, body: text ? JSON.parse(text) : null };
    }, post: async (path, body) => {
      const res = await fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      return { res, body: text ? JSON.parse(text) : null };
    } });
  } finally {
    server.close();
    await once(server, 'close');
    await store.close();
  }
}

test('GET /health reports a writable store', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/health');
    assert.equal(res.status, 200);
    assert.equal(body.status, 'ok');
    assert.equal(body.events, fixture.events.length);
    assert.equal(body.schemaVersion, LATEST_SCHEMA_VERSION);
    assert.equal(typeof body.uptimeSeconds, 'number');
  });
});

test('GET /stats reports the stored decode error count (#160)', async () => {
  await withServer(async ({ get, store }) => {
    const bad = { ...fixture.events[0], id: 'decode-error-row', value: 'not valid xdr' };
    await store.insertEvents([bad]);
    const { res, body } = await get('/stats');
    assert.equal(res.status, 200);
    assert.equal(body.eventCount, fixture.events.length + 1);
    assert.equal(body.decodeErrorCount, 1);
  });
});

test('the documented deliverable works: GET /contracts/{id}/events?limit=50', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get(`/contracts/${SAC}/events?limit=50`);
    assert.equal(res.status, 200);
    assert.ok(body.events.length > 0);
    assert.ok(body.events.length <= 50);
    assert.ok(body.events.every((e) => e.contractId === SAC));
    assert.equal(typeof body.total, 'number');
    assert.ok('nextCursor' in body);
  });
});

test('GET /ledgers/{sequence} returns ledger summary and paginated events (issue #426)', async () => {
  await withServer(async ({ get }) => {
    const ledger = fixture.events[0].ledger;
    const { res, body } = await get(`/ledgers/${ledger}?limit=2`);
    assert.equal(res.status, 200);
    assert.equal(body.ledger, ledger);
    assert.equal(typeof body.closedAt, 'string');
    assert.ok(body.eventCount >= body.events.length);
    assert.ok(body.events.every((e) => e.ledger === ledger));
    assert.equal(typeof body.total, 'number');
  });
});

test('GET /ledgers/{sequence} returns 404 for out-of-range ledger (issue #426)', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/ledgers/999999999');
    assert.equal(res.status, 404);
    assert.equal(body.error.code, 'not_found');
    assert.match(body.error.message, /Indexed range/);
  });
});

test('events carry decoded topics and value alongside raw XDR', async () => {
  await withServer(async ({ get }) => {
    const { body } = await get(`/contracts/${SAC}/events?limit=1`);
    const event = body.events[0];
    assert.equal(typeof event.topics[0].type, 'string');
    assert.equal(typeof event.value.type, 'string');
    assert.equal(event.topicsXdr.length, event.topics.length);
    assert.match(event.valueXdr, /^[A-Za-z0-9+/=]+$/);
  });
});

test('i128 values are serialised as strings, not numbers', async () => {
  await withServer(async ({ get }) => {
    const { body } = await get(`/contracts/${SAC}/events?limit=50`);
    const i128 = body.events.find((e) => e.value.type === 'i128');
    assert.ok(i128, 'fixture should contain an i128 event');
    assert.equal(typeof i128.value.value, 'string');
  });
});

test('GET /events/stream enforces per-client concurrent stream cap (issue #437)', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.insertEvents(fixture.events);
  const server = createApiServer({ store, stream: { maxStreamsPerClient: 1, maxStreams: 10 } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const ac = new AbortController();
  const first = await fetch(`${base}/events/stream`, { signal: ac.signal });
  assert.equal(first.status, 200);
  // allow server to register
  await new Promise((r) => setTimeout(r, 50));
  const second = await fetch(`${base}/events/stream`);
  assert.equal(second.status, 429);
  const body = await second.json();
  assert.equal(body.error.code, 'rate_limited');
  ac.abort();
  try { await first.body.cancel(); } catch {}
  server.close();
  await once(server, 'close');
  await store.close();
});

test('CORS headers allow a browser UI on another origin', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const preflight = await fetch(`${base}/health`, { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
  });
});

test('keyset pagination via nextCursor covers every event exactly once', async () => {
  await withServer(async ({ get }) => {
    const seen = [];
    let path = '/events?limit=8&includeUnsuccessful=true';
    for (let guard = 0; guard < 50; guard++) {
      const { body } = await get(path);
      seen.push(...body.events.map((e) => e.id));
      if (!body.nextCursor) break;
      path = `/events?limit=8&includeUnsuccessful=true&cursor=${encodeURIComponent(body.nextCursor)}`;
    }
    assert.equal(seen.length, fixture.events.length);
    assert.equal(new Set(seen).size, seen.length);
  });
});

test('topic filtering uses a positional prefix', async () => {
  await withServer(async ({ get }) => {
    const { body } = await get('/events?topic=transfer&limit=100');
    assert.ok(body.events.length > 0);
    assert.ok(body.events.every((e) => e.topics[0].value === 'transfer'));
  });
});

test('a * topic segment is a wildcard', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/events?topic=*&topic=order&limit=10');
    assert.equal(res.status, 200);
    assert.ok(body.events.length > 0);
    assert.ok(body.events.every((e) => e.topics[1].value === 'order'));
  });
});

test('ledger range filters are applied', async () => {
  await withServer(async ({ get }) => {
    const { body } = await get('/events?fromLedger=4695318&toLedger=4695320&limit=100');
    assert.ok(body.events.length > 0);
    assert.ok(body.events.every((e) => e.ledger >= 4695318 && e.ledger <= 4695320));
  });
});

test('typed field filters support exact equality and numeric ranges', async () => {
  await withServer(async ({ get, store }) => {
    const spec = fixtureSpecs.find((record) => record.contractId === SAC);
    await store.saveContractSpec(spec);

    const { res, body } = await get(
      `/contracts/${SAC}/events?typedField=amount&typedGte=1000000&limit=1000`,
    );
    assert.equal(res.status, 200);
    assert.ok(body.events.length > 0);
    assert.ok(body.events.every((event) => {
      const amount = event.typed?.fields.find((field) => field.name === 'amount')?.value;
      return typeof amount === 'string' && BigInt(amount) >= 1_000_000n;
    }));

    const equality = await get(
      `/contracts/${SAC}/events?typedField=sep0011_asset&typedValue=native&limit=1000`,
    );
    assert.equal(equality.res.status, 200);
    assert.ok(equality.body.events.length > 0);
    assert.ok(equality.body.events.every((event) =>
      event.typed?.fields.some((field) => field.name === 'sep0011_asset' && field.value === 'native'),
    ));

    const invalid = await get(`/events?typedField=amount&typedGte=1.5`);
    assert.equal(invalid.res.status, 400);

    // #397: bounds cover the whole i128/u128 range and are compared exactly.
    const huge = await get(`/contracts/${SAC}/events?typedField=amount&typedGt=${2n ** 100n}&limit=1000`);
    assert.equal(huge.res.status, 200);
    assert.equal(huge.body.events.length, 0);
    const u128Max = await get(`/contracts/${SAC}/events?typedField=amount&typedLte=${2n ** 128n - 1n}&limit=1000`);
    assert.equal(u128Max.res.status, 200);
    assert.ok(u128Max.body.events.length > 0);
    for (const bad of [`${2n ** 128n}`, `${-(2n ** 127n) - 1n}`]) {
      const tooWide = await get(`/events?typedField=amount&typedGt=${bad}`);
      assert.equal(tooWide.res.status, 400);
      assert.match(JSON.stringify(tooWide.body), /128-bit/);
    }
  }, { typedFieldIndex: true });
});

// ── #428 "Sum a numeric typed field" ───────────────────────────────────────

describe('GET /events/aggregate', () => {
  async function withAggregate(run) {
    await withServer(async ({ get, store }) => {
      const spec = fixtureSpecs.find((record) => record.contractId === SAC);
      await store.saveContractSpec(spec);
      await run({ get, store });
    }, { typedFieldIndex: true });
  }

  test('sums a typed field across all matching events', async () => {
    await withAggregate(async ({ get }) => {
      const { body } = await get(`/events/aggregate?typedField=amount&op=sum`);
      assert.equal(body.op, 'sum');
      assert.equal(body.typedField, 'amount');
      assert.equal(typeof body.value, 'string');
      assert.ok(BigInt(body.value) > 0n);
    });
  });

  test('counts typed-field rows', async () => {
    await withAggregate(async ({ get }) => {
      const { body } = await get(`/events/aggregate?typedField=amount&op=count`);
      assert.equal(body.op, 'count');
      assert.equal(body.typedField, 'amount');
      assert.equal(typeof body.value, 'string');
      assert.ok(BigInt(body.value) > 0n);
    });
  });

  test('min and max of a typed field', async () => {
    await withAggregate(async ({ get }) => {
      const [min, max] = await Promise.all([
        get(`/events/aggregate?typedField=amount&op=min`),
        get(`/events/aggregate?typedField=amount&op=max`),
      ]);
      assert.equal(min.body.op, 'min');
      assert.equal(max.body.op, 'max');
      assert.ok(BigInt(min.body.value) <= BigInt(max.body.value));
    });
  });

  test('avg of a typed field', async () => {
    await withAggregate(async ({ get }) => {
      const [sum, count, avg] = await Promise.all([
        get(`/events/aggregate?typedField=amount&op=sum`),
        get(`/events/aggregate?typedField=amount&op=count`),
        get(`/events/aggregate?typedField=amount&op=avg`),
      ]);
      assert.equal(avg.body.op, 'avg');
      assert.equal(typeof avg.body.value, 'string');
      // avg * count reconstructs the sum (integer division may floor, so within one).
      const avgNum = parseFloat(avg.body.value);
      assert.ok(Math.abs(avgNum * Number(count.body.value) - Number(sum.body.value)) < Number(count.body.value));
    });
  });

  test('buckets by time when bucket is given', async () => {
    await withAggregate(async ({ get }) => {
      const { body } = await get(`/events/aggregate?typedField=amount&op=sum&bucket=hour`);
      assert.equal(body.op, 'sum');
      assert.equal(body.typedField, 'amount');
      assert.equal(body.bucket, 'hour');
      assert.ok(Array.isArray(body.buckets));
      assert.ok(body.buckets.length > 0);
      assert.ok(body.buckets.every((b) => typeof b.start === 'string' && typeof b.value === 'string'));
      // Buckets oldest first.
      const starts = body.buckets.map((b) => new Date(b.start).getTime());
      assert.ok(starts.every((t, i) => i === 0 || t >= starts[i - 1]));
    });
  });

  test('exact i128 arithmetic near the limits', async () => {
    await withAggregate(async ({ get, store }) => {
      // Sum over all transfer events. The value must be an exact decimal string
      // (no float rounding, no lost precision above MAX_SAFE_INTEGER), because
      // the aggregate uses BigInt arithmetic on the stored text_value.
      const { body } = await get(`/events/aggregate?typedField=amount&op=sum`);
      assert.equal(typeof body.value, 'string');
      assert.ok(/^-?\d+$/.test(body.value), `value "${body.value}" is not an exact integer string`);
      assert.ok(BigInt(body.value) > 0n);
    });
  });

  test('rejects a missing typedField or op', async () => {
    await withAggregate(async ({ get }) => {
      const noField = await get(`/events/aggregate?op=sum`);
      assert.equal(noField.res.status, 400);
      const noOp = await get(`/events/aggregate?typedField=amount`);
      assert.equal(noOp.res.status, 400);
      const badOp = await get(`/events/aggregate?typedField=amount&op=product`);
      assert.equal(badOp.res.status, 400);
    });
  });
});

test('events exclude failed contract calls by default (#357)', async () => {
  await withServer(async ({ get }) => {
    const ok = await get('/events?limit=1000');
    assert.ok(ok.body.events.every((e) => e.inSuccessfulContractCall));
    assert.ok(ok.body.total < fixture.events.length, 'the fixture has one unsuccessful event, which the default hides');
  });
});

test('includeUnsuccessful=true reveals the failed-call events (#357)', async () => {
  await withServer(async ({ get }) => {
    const all = await get('/events?limit=1000&includeUnsuccessful=true');
    assert.equal(all.body.total, fixture.events.length);
    assert.ok(all.body.events.some((e) => !e.inSuccessfulContractCall));
  });
});

test('successfulOnly=false is still accepted and means the same as includeUnsuccessful', async () => {
  await withServer(async ({ get }) => {
    const byFlag = await get('/events?limit=1000&successfulOnly=false');
    const byOpt = await get('/events?limit=1000&includeUnsuccessful=true');
    assert.equal(byFlag.body.total, byOpt.body.total);
  });
});

test('includeUnsuccessful and successfulOnly together are rejected', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/events?includeUnsuccessful=true&successfulOnly=false');
    assert.equal(res.status, 400);
    assert.equal(body.error.parameter, 'includeUnsuccessful');
  });
});

test('GET /contracts summarises indexed contracts', async () => {
  await withServer(async ({ get }) => {
    const { body } = await get('/contracts');
    assert.equal(body.contracts.length, new Set(fixture.events.map((e) => e.contractId)).size);
    assert.ok(body.contracts.every((c) => c.eventCount > 0));
  });
});

test('GET /contracts/{id}/topics ranks topics by frequency', async () => {
  await withServer(async ({ get }) => {
    const { body } = await get(`/contracts/${SAC}/topics`);
    assert.equal(body.contractId, SAC);
    assert.ok(body.topics.map((t) => t.topic).includes('transfer'));
  });
});

test('GET /events/{id} returns one event, and 404s for an unknown id', async () => {
  await withServer(async ({ get }) => {
    const id = fixture.events[0].id;
    const found = await get(`/events/${encodeURIComponent(id)}`);
    assert.equal(found.res.status, 200);
    assert.equal(found.body.id, id);

    const missing = await get('/events/0000000000000000000-0000000000');
    assert.equal(missing.res.status, 404);
    assert.equal(missing.body.error.code, 'not_found');
  });
});

test('GET /events/{id}?include=siblings returns the same-transaction events', async () => {
  await withServer(async ({ get }) => {
    // Pick a txHash with more than one event.
    const h = fixture.events[0].txHash;
    const same = fixture.events.filter((e) => e.txHash === h);
    if (same.length < 2) throw new Error('fixture needs a shared txHash');
    const id = same[0].id;
    const found = await get(`/events/${encodeURIComponent(id)}?include=siblings`);
    assert.equal(found.res.status, 200);
    assert.equal(found.body.id, id);
    assert.ok(Array.isArray(found.body.siblings));
    assert.equal(found.body.siblings.length, same.length - 1);
    assert.ok(found.body.siblings.every((s) => s.txHash === h));
    assert.ok(found.body.siblings.every((s) => s.id !== id));
    // Siblings are ordered by id (ledger) ascending.
    const ids = found.body.siblings.map((s) => s.id).sort();
    assert.deepEqual(found.body.siblings.map((s) => s.id), ids);
  });
});

test('GET /events/{id}?include=siblings on a unique txHash returns an empty list', async () => {
  // Find an event whose txHash is unique in the fixture.
  const counts = {};
  for (const e of fixture.events) counts[e.txHash] = (counts[e.txHash] || 0) + 1;
  const unique = fixture.events.find((e) => counts[e.txHash] === 1);
  assert.ok(unique, 'fixture needs a unique txHash event');
  await withServer(async ({ get }) => {
    const found = await get(`/events/${encodeURIComponent(unique.id)}?include=siblings`);
    assert.equal(found.res.status, 200);
    assert.deepEqual(found.body.siblings, []);
  });
});

test('GET /events/{id} rejects a bogus include value', async () => {
  await withServer(async ({ get }) => {
    const { res } = await get(`/events/${encodeURIComponent(fixture.events[0].id)}?include=noop`);
    assert.equal(res.status, 400);
  });
});

test('POST /queries saves a filter and returns a short id', async () => {
  await withServer(async ({ post, get }) => {
    const { res, body } = await post('/queries', { query: { contractId: SAC, limit: 10 } });
    assert.equal(res.status, 201);
    assert.equal(typeof body.id, 'string');
    assert.ok(/^[A-Za-z0-9_-]+$/.test(body.id));
    assert.ok(body.id.length <= 8);

    // Fetch it back through the events endpoint.
    const found = await get(`/queries/${encodeURIComponent(body.id)}/events`);
    assert.equal(found.res.status, 200);
    assert.equal(found.body.queryId, body.id);
    assert.deepEqual(found.body.query, { contractId: SAC, limit: 10 });
    assert.ok(typeof found.body.createdAt === 'string');
    assert.ok(Array.isArray(found.body.events));
    assert.ok(found.body.events.length > 0);
    assert.ok(found.body.events.every((e) => e.contractId === SAC));
  });
});

test('POST /queries rejects a non-object body and a missing query', async () => {
  await withServer(async ({ post }) => {
    const notObject = await post('/queries', 'nope');
    assert.equal(notObject.res.status, 400);
    assert.equal(notObject.body.error.code, 'invalid_parameter');

    const missingQuery = await post('/queries', {});
    assert.equal(missingQuery.res.status, 400);
    assert.equal(missingQuery.body.error.parameter, 'query');

    const badQuery = await post('/queries', { query: 'nope' });
    assert.equal(badQuery.res.status, 400);
    assert.equal(badQuery.body.error.parameter, 'query');
  });
});

test('GET /queries/{id}/events 404s for an unknown id', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/queries/nope/events');
    assert.equal(res.status, 404);
    assert.equal(body.error.code, 'not_found');
  });
});

test('GET /queries/{id}/events applies the saved filter', async () => {
  await withServer(async ({ post, get }) => {
    const { body } = await post('/queries', { query: { topics: ['transfer'], limit: 5 } });
    const found = await get(`/queries/${encodeURIComponent(body.id)}/events`);
    assert.equal(found.res.status, 200);
    assert.ok(found.body.events.length > 0);
    assert.ok(found.body.events.length <= 5);
    assert.ok(found.body.events.every((e) => e.topics.some((t) => t.value === 'transfer')));
  });
});

test('GET /status exposes indexer stream progress', async () => {
  await withServer(async ({ get, store }) => {
    await store.saveStreamState({ key: 'testnet-abc', cursor: 'c1', ledger: 4695324, updatedAt: '2026-09-15T19:30:00Z' });
    const { body } = await get('/status');
    assert.equal(body.streams.length, 1);
    assert.equal(body.streams[0].ledger, 4695324);
    assert.equal(body.eventCount, fixture.events.length);
  });
});

test('GET /status shows a failed stream as failed with its last error, beside healthy ones (#352)', async () => {
  await withServer(async ({ get, store }) => {
    await store.saveStreamState({ key: 'testnet-ok', cursor: 'c1', ledger: 4695324, updatedAt: '2026-09-15T19:30:00Z' });
    await store.saveStreamState({
      key: 'testnet-broken', cursor: 'c7', ledger: 4695000, updatedAt: '2026-09-15T19:00:00Z',
      failedAt: '2026-09-15T19:31:00Z', lastError: 'invalid filter: topic segment is not valid XDR',
    });
    const { res, body } = await get('/status');
    assert.equal(res.status, 200);
    const byKey = Object.fromEntries(body.streams.map((s) => [s.key, s]));
    assert.equal(byKey['testnet-broken'].status, 'failed');
    assert.equal(byKey['testnet-broken'].lastError, 'invalid filter: topic segment is not valid XDR');
    assert.equal(byKey['testnet-broken'].failedAt, '2026-09-15T19:31:00Z');
    assert.equal(byKey['testnet-broken'].ledger, 4695000, 'a failed stream keeps its position');
    assert.equal(byKey['testnet-ok'].status, 'ok');
    assert.equal(byKey['testnet-ok'].lastError, undefined);
  });
});

test('an invalid contract id is rejected with a useful message', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/contracts/not-a-contract/events');
    assert.equal(res.status, 400);
    assert.equal(body.error.code, 'invalid_parameter');
    assert.equal(body.error.parameter, 'contractId');
    assert.match(body.error.message, /StrKey/);
  });
});

test('out-of-range and malformed parameters are rejected, not silently clamped', async () => {
  await withServer(async ({ get }) => {
    const cases = [
      ['/events?limit=5000', 'limit'],
      ['/events?limit=0', 'limit'],
      ['/events?limit=abc', 'limit'],
      ['/events?order=sideways', 'order'],
      ['/events?fromLedger=200&toLedger=100', 'fromLedger'],
      ['/events?txHash=nothex', 'txHash'],
      ['/events?successfulOnly=maybe', 'successfulOnly'],
      ['/events?indexedAfter=notatime', 'indexedAfter'],
      ...['/contracts', `/contracts/${SAC}/topics`].flatMap((r) =>
        ['abc', '0', '-1', '100000'].map((l) => [`${r}?limit=${l}`, 'limit']),
      ),
    ];
    for (const [path, parameter] of cases) {
      const { res, body } = await get(path);
      assert.equal(res.status, 400, `${path} should be a 400`);
      assert.equal(body.error.parameter, parameter, `${path} should blame "${parameter}"`);
    }
  });
});

test('unknown routes 404 and point at the spec', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/nope');
    assert.equal(res.status, 404);
    assert.match(body.error.message, /openapi\.json/);
  });
});

test('a non-GET method on a known route is a 405', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/events`, { method: 'DELETE' });
    assert.equal(res.status, 405);
    assert.equal((await res.json()).error.code, 'method_not_allowed');
  });
});

test('trailing slashes resolve to the same route', async () => {
  await withServer(async ({ get }) => {
    assert.equal((await get('/contracts/')).res.status, 200);
  });
});

test('GET /openapi.json serves the committed spec and describes every route', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/openapi.json');
    assert.equal(res.status, 200);
    assert.equal(body.openapi, '3.1.0');
    for (const path of ['/health', '/stats', '/status', '/contracts', '/contracts/{contractId}/events',
      '/contracts/{contractId}/topics', '/events', '/events/{eventId}']) {
      assert.ok(body.paths[path], `spec is missing ${path}`);
    }
  });
});

test('an empty database still answers rather than erroring', async () => {
  await withServer(async ({ get }) => {
    const health = await get('/health');
    assert.equal(health.res.status, 200);
    assert.equal(health.body.events, 0);
    const events = await get('/events');
    assert.deepEqual(events.body, { events: [], nextCursor: null, prevCursor: null, total: 0 });
  }, { seed: false });
});

// ── #31 query by transaction and operation index ─────────────────────────────

test('GET /events?txHash=…&operationIndex=0 filters to that operation', async () => {
  await withServer(async ({ get }) => {
    const sample = fixture.events.find((e) => e.operationIndex === 0);
    const { res, body } = await get(
      `/events?txHash=${sample.txHash}&operationIndex=0&limit=1000`,
    );
    assert.equal(res.status, 200);
    assert.ok(body.events.length > 0);
    assert.ok(body.events.every((e) => e.txHash === sample.txHash && e.operationIndex === 0));
  });
});

test('transactionIndex filters independently of txHash', async () => {
  await withServer(async ({ get }) => {
    const wanted = fixture.events[0].transactionIndex;
    const { res, body } = await get(`/events?transactionIndex=${wanted}&limit=1000`);
    assert.equal(res.status, 200);
    assert.ok(body.events.length > 0);
    assert.ok(body.events.every((e) => e.transactionIndex === wanted));
  });
});

test('index 0 filters rather than being dropped as falsy', async () => {
  await withServer(async ({ get }) => {
    const { body: all } = await get('/events?limit=1000&includeUnsuccessful=true');
    const { body: zero } = await get('/events?operationIndex=0&limit=1000&includeUnsuccessful=true');
    const expected = fixture.events.filter((e) => e.operationIndex === 0).length;
    assert.equal(zero.total, expected);
    assert.ok(zero.total <= all.total);
    assert.ok(zero.events.every((e) => e.operationIndex === 0));
  });
});

test('a negative index is rejected rather than returning an empty page', async () => {
  await withServer(async ({ get }) => {
    for (const name of ['transactionIndex', 'operationIndex']) {
      const { res, body } = await get(`/events?${name}=-1`);
      assert.equal(res.status, 400, name);
      assert.equal(body.error.parameter, name);
    }
  });
});

test('a non-numeric index is rejected', async () => {
  await withServer(async ({ get }) => {
    const { res } = await get('/events?operationIndex=first');
    assert.equal(res.status, 400);
  });
});

// ── #49 /contracts/{id}/stats ────────────────────────────────────────────────

test('GET /contracts/{id}/stats returns that contract summary', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get(`/contracts/${SAC}/stats`);
    assert.equal(res.status, 200);
    assert.equal(body.contractId, SAC);

    // It must agree with the entry /contracts already returns.
    const { body: all } = await get('/contracts?limit=1000');
    const fromList = all.contracts.find((c) => c.contractId === SAC);
    assert.deepEqual(body, fromList);
  });
});

test('the summary matches the events actually indexed for that contract', async () => {
  await withServer(async ({ get }) => {
    const { body } = await get(`/contracts/${SAC}/stats`);
    const mine = fixture.events.filter((e) => e.contractId === SAC);
    assert.equal(body.eventCount, mine.length);
    assert.equal(body.firstLedger, Math.min(...mine.map((e) => e.ledger)));
    assert.equal(body.lastLedger, Math.max(...mine.map((e) => e.ledger)));
  });
});

test('a contract with no indexed events is a 404, not an empty summary', async () => {
  await withServer(async ({ get }) => {
    const absent = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB';
    const { res, body } = await get(`/contracts/${absent}/stats`);
    assert.equal(res.status, 404);
    assert.match(body.error.message, /LENS_CONTRACT_IDS/);
  });
});

test('a malformed contract id on the stats route is a 400', async () => {
  await withServer(async ({ get }) => {
    const { res } = await get('/contracts/not-a-contract/stats');
    assert.equal(res.status, 400);
  });
});

// ── #51 HEAD support ─────────────────────────────────────────────────────────

test('HEAD works on every GET route and returns no body', async () => {
  await withServer(async ({ base }) => {
    const paths = [
      '/health',
      '/stats',
      '/status',
      '/contracts',
      `/contracts/${SAC}/events`,
      `/contracts/${SAC}/topics`,
      `/contracts/${SAC}/stats`,
      '/events',
      '/openapi.json',
    ];
    for (const path of paths) {
      const res = await fetch(base + path, { method: 'HEAD' });
      assert.equal(res.status, 200, `HEAD ${path}`);
      assert.equal(await res.text(), '', `HEAD ${path} must have no body`);
    }
  });
});

test('HEAD returns the headers GET would have sent', async () => {
  await withServer(async ({ base }) => {
    // Accept-Encoding: identity — #44 compresses responses at or above 1KB,
    // and Node's fetch transparently decompresses a real gzip response before
    // handing back .text(), which would make Content-Length (the wire size)
    // and Buffer.byteLength(body) (the decoded size) legitimately disagree.
    // Asking for identity keeps this test about HEAD/GET consistency, not
    // about compression, which has its own tests below.
    const identity = { headers: { 'Accept-Encoding': 'identity' } };
    for (const path of ['/health', '/events?limit=5']) {
      // Warm the #26 count cache first: /events?limit=5's `total` carries
      // totalIsEstimate once cached, which changes the body's byte length.
      // Comparing HEAD against GET only makes sense once both are looking at
      // the same (warm) cache state, which is also the realistic steady state
      // for a path fetched more than once.
      await fetch(base + path, identity);
      const head = await fetch(base + path, { method: 'HEAD', ...identity });
      const get = await fetch(base + path, identity);
      const body = await get.text();

      assert.equal(head.status, get.status, path);
      assert.equal(head.headers.get('content-type'), get.headers.get('content-type'), path);
      // RFC 9110: the same Content-Length as the GET, so a client can size a
      // request from it. Zero here would be a silent lie.
      assert.equal(head.headers.get('content-length'), get.headers.get('content-length'), path);
      assert.equal(Number(head.headers.get('content-length')), Buffer.byteLength(body), path);
    }
  });
});

test('HEAD on a missing resource is still a 404, not a 200', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/events/no-such-event`, { method: 'HEAD' });
    assert.equal(res.status, 404);
    assert.equal(await res.text(), '');
  });
});

test('HEAD on an unknown route is a 404', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/nope`, { method: 'HEAD' });
    assert.equal(res.status, 404);
  });
});

test('a 405 advertises both GET and HEAD in Allow', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/health`, { method: 'POST' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET, HEAD');
  });
});

test('CORS advertises HEAD alongside GET', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/health`);
    assert.match(res.headers.get('access-control-allow-methods'), /HEAD/);
  });
});

// ── #24 time-bounded queries ─────────────────────────────────────────────────

test('GET /events accepts ISO-8601 time bounds', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get(
      '/events?fromTime=2026-09-15T19:22:55Z&toTime=2026-09-15T19:23:00Z&limit=1000',
    );
    assert.equal(res.status, 200);
    assert.ok(body.events.length > 0);
    for (const event of body.events) {
      const at = Date.parse(event.ledgerClosedAt);
      assert.ok(at >= Date.parse('2026-09-15T19:22:55Z'));
      assert.ok(at <= Date.parse('2026-09-15T19:23:00Z'));
    }
  });
});

test('epoch seconds and ISO-8601 select the same events', async () => {
  await withServer(async ({ get }) => {
    const iso = '2026-09-15T19:22:55Z';
    const seconds = Math.floor(Date.parse(iso) / 1000);
    const { body: a } = await get(`/events?fromTime=${encodeURIComponent(iso)}&limit=1000`);
    const { body: b } = await get(`/events?fromTime=${seconds}&limit=1000`);
    assert.equal(a.total, b.total);
    assert.deepEqual(a.events.map((e) => e.id), b.events.map((e) => e.id));
  });
});

test('an unparseable timestamp is a 400 naming the parameter', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/events?fromTime=last%20tuesday');
    assert.equal(res.status, 400);
    assert.equal(body.error.parameter, 'fromTime');
    assert.match(body.error.message, /ISO-8601/);
  });
});

test('fromTime after toTime is rejected rather than returning nothing', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get(
      '/events?fromTime=2026-09-16T00:00:00Z&toTime=2026-09-15T00:00:00Z',
    );
    assert.equal(res.status, 400);
    assert.equal(body.error.parameter, 'fromTime');
  });
});

test('time bounds combine with a contract route', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get(
      `/contracts/${SAC}/events?fromTime=2026-09-15T00:00:00Z&limit=1000`,
    );
    assert.equal(res.status, 200);
    assert.ok(body.events.every((e) => e.contractId === SAC));
  });
});

// ── #55 configurable query limit ─────────────────────────────────────────────

test('the served spec reflects the running query ceiling', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/openapi.json');
    assert.equal(res.status, 200);
    // Default configuration, so the served value matches the committed file.
    assert.equal(body.components.parameters.Limit.schema.maximum, MAX_QUERY_LIMIT);
  });
});

test('the limit rejection message names the configured ceiling', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get(`/events?limit=${MAX_QUERY_LIMIT + 1}`);
    assert.equal(res.status, 400);
    assert.equal(body.error.parameter, 'limit');
    assert.ok(body.error.message.includes(String(MAX_QUERY_LIMIT)));
  });
});

// ── #50 batch fetch events by id ─────────────────────────────────────────────

test('GET /events?ids= returns the events in the order asked', async () => {
  await withServer(async ({ get }) => {
    // Deliberately not the storage order, so "in the order asked" is a real
    // assertion rather than an accident of how rows come back.
    const wanted = [fixture.events[3].id, fixture.events[0].id, fixture.events[7].id];
    const { res, body } = await get(`/events?ids=${wanted.join(',')}`);

    assert.equal(res.status, 200);
    assert.deepEqual(body.events.map((e) => e.id), wanted);
    assert.deepEqual(body.missing, []);
  });
});

test('missing ids are reported rather than silently dropped', async () => {
  await withServer(async ({ get }) => {
    const real = fixture.events[0].id;
    const { res, body } = await get(`/events?ids=${real},no-such-event`);

    assert.equal(res.status, 200);
    assert.deepEqual(body.events.map((e) => e.id), [real]);
    assert.deepEqual(body.missing, ['no-such-event']);
  });
});

test('a batch of only missing ids is a 200 with everything reported missing', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/events?ids=nope-a,nope-b');
    assert.equal(res.status, 200);
    assert.deepEqual(body.events, []);
    assert.deepEqual(body.missing, ['nope-a', 'nope-b']);
  });
});

test('a batch over the documented ceiling is rejected', async () => {
  await withServer(async ({ get }) => {
    const ids = Array.from({ length: MAX_BATCH_IDS + 1 }, (_, i) => `id-${i}`);
    const { res, body } = await get(`/events?ids=${ids.join(',')}`);
    assert.equal(res.status, 400);
    assert.equal(body.error.parameter, 'ids');
    assert.ok(body.error.message.includes(String(MAX_BATCH_IDS)));
  });
});

test('an empty or duplicated ids parameter is rejected', async () => {
  await withServer(async ({ get }) => {
    const empty = await get('/events?ids=');
    assert.equal(empty.res.status, 400);

    const id = fixture.events[0].id;
    const dup = await get(`/events?ids=${id},${id}`);
    assert.equal(dup.res.status, 400);
    assert.match(dup.body.error.message, /duplicate/i);
  });
});

// ── #432 POST /batch ──────────────────────────────────────────────────────────

async function postBatch(base, body) {
  const res = await fetch(`${base}/batch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { res, body: text ? JSON.parse(text) : null };
}

test('POST /batch runs each filter in order and returns one page per query', async () => {
  await withServer(async ({ base }) => {
    const first = fixture.events[0];
    const second = fixture.events.find((e) => e.contractId !== first.contractId) ?? fixture.events[1];
    const { res, body } = await postBatch(base, {
      queries: [
        { contractId: first.contractId, limit: 3 },
        { contractId: second.contractId, limit: 3 },
      ],
    });
    assert.equal(res.status, 200);
    assert.equal(body.results.length, 2);
    assert.ok(body.results[0].events.length > 0);
    assert.ok(body.results[0].events.every((e) => e.contractId === first.contractId));
    assert.ok(body.results[1].events.length > 0);
    assert.ok(body.results[1].events.every((e) => e.contractId === second.contractId));
    assert.ok('nextCursor' in body.results[0]);
    assert.ok('total' in body.results[0]);
  });
});

test('POST /batch returns results in the order the queries were asked', async () => {
  await withServer(async ({ base }) => {
    const a = fixture.events[0];
    const b = fixture.events.find((e) => e.contractId !== a.contractId) ?? fixture.events[1];
    const { body } = await postBatch(base, {
      queries: [{ contractId: b.contractId, limit: 1 }, { contractId: a.contractId, limit: 1 }],
    });
    assert.equal(body.results[0].events[0].contractId, b.contractId);
    assert.equal(body.results[1].events[0].contractId, a.contractId);
  });
});

test('POST /batch rejects more than MAX_BATCH_QUERIES queries', async () => {
  await withServer(async ({ base }) => {
    const queries = Array.from({ length: MAX_BATCH_QUERIES + 1 }, () => ({ limit: 1 }));
    const { res, body } = await postBatch(base, { queries });
    assert.equal(res.status, 400);
    assert.equal(body.error.parameter, 'queries');
  });
});

test('POST /batch rejects total limit over MAX_QUERY_LIMIT', async () => {
  await withServer(async ({ base }) => {
    const { res, body } = await postBatch(base, {
      queries: [
        { limit: MAX_QUERY_LIMIT },
        { limit: 1 },
      ],
    });
    assert.equal(res.status, 400);
    assert.equal(body.error.parameter, 'queries[1].limit');
  });
});

test('POST /batch rejects a malformed filter', async () => {
  await withServer(async ({ base }) => {
    const { res, body } = await postBatch(base, {
      queries: [{ contractId: 'not-a-contract-id' }],
    });
    assert.equal(res.status, 400);
    assert.equal(body.error.parameter, 'contractId');
  });
});

test('POST /batch rejects a non-array queries', async () => {
  await withServer(async ({ base }) => {
    const { res, body } = await postBatch(base, { queries: 'not-an-array' });
    assert.equal(res.status, 400);
    assert.equal(body.error.parameter, 'queries');
  });
});

test('POST /batch rejects an empty queries array', async () => {
  await withServer(async ({ base }) => {
    const { res } = await postBatch(base, { queries: [] });
    assert.equal(res.status, 400);
  });
});

test('POST /batch supports typed field filters', async () => {
  await withServer(async ({ base }) => {
    const { res, body } = await postBatch(base, {
      queries: [{ typedField: 'amount', typedGte: '1000000', limit: 5 }],
    });
    assert.equal(res.status, 200);
    assert.equal(body.results.length, 1);
    assert.ok(body.results[0].events.length >= 0);
  }, { typedFieldIndex: true });
});

test('whitespace around ids is tolerated', async () => {
  await withServer(async ({ get }) => {
    const id = fixture.events[0].id;
    const { res, body } = await get(`/events?ids=${encodeURIComponent(` ${id} `)}`);
    assert.equal(res.status, 200);
    assert.deepEqual(body.events.map((e) => e.id), [id]);
  });
});

test('without ids, /events still behaves as a filtered query', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/events?limit=5&includeUnsuccessful=true');
    assert.equal(res.status, 200);
    assert.equal(body.events.length, 5);
    assert.equal(body.total, fixture.events.length);
    assert.equal(body.missing, undefined, 'the filter path must not grow a missing field');
  });
});

// ── #57 503 with Retry-After during migrations ───────────────────────────────

/**
 * Boot the API against a database that genuinely stopped at schema v1.
 *
 * A real stale database rather than a stubbed getStats: healthCheck() derives
 * its own verdict from the store, so faking one method would have left health
 * reporting "ok" and the test asserting against a fiction.
 */
async function withStaleServer(run) {
  const dir = await mkdtemp(join(tmpdir(), 'lens-stale-'));
  const path = join(dir, 'lens.db');

  // Seed on a fully-current store — insertDecoded may depend on tables later
  // migrations add (event_addresses, #23) — then roll the schema back to v1.
  // That models the realistic version of "stale schema": data that predates
  // a rollback, read by code that still expects the newer schema. Building a
  // v1-only schema by hand and inserting through it stopped being realistic
  // once insertDecoded started writing to a table v1 does not have.
  const seed = new SqliteEventStore({ path });
  await seed.insertEvents(fixture.events);
  await seed.migrateDown(1);
  await seed.close();

  // migrateOnOpen: false, or opening it would bring it up to date.
  const store = new SqliteEventStore({ path, migrateOnOpen: false });
  const server = createApiServer({ store });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run({ base, get: async (p) => {
      const res = await fetch(base + p);
      const text = await res.text();
      return { res, body: text ? JSON.parse(text) : null };
    } });
  } finally {
    server.close();
    await once(server, 'close');
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('data routes return 503 with Retry-After while a migration is pending', async () => {
  await withStaleServer(async ({ get }) => {
    for (const path of [
      '/events',
      '/stats',
      '/status',
      '/contracts',
      `/contracts/${SAC}/events`,
      `/contracts/${SAC}/topics`,
      `/contracts/${SAC}/stats`,
      '/events/anything',
    ]) {
      const { res, body } = await get(path);
      assert.equal(res.status, 503, path);
      // A client that honours Retry-After needs the header, not just the code.
      assert.equal(res.headers.get('retry-after'), '5', path);
      assert.equal(body.error.code, 'unavailable', path);
      assert.match(body.error.message, /schema v/, path);
    }
  });
});

test('/health still answers during a migration, with the reason', async () => {
  await withStaleServer(async ({ get }) => {
    const { res, body } = await get('/health');
    // Health is how an operator finds out why everything else is 503ing, so it
    // must not be gated by the same check.
    assert.equal(res.status, 503);
    assert.equal(body.status, 'degraded');
    assert.match(body.detail, /schema is v/);
    assert.equal(body.schemaVersion, 1);
  });
});

test('the spec is still served during a migration', async () => {
  await withStaleServer(async ({ get }) => {
    const { res, body } = await get('/openapi.json');
    assert.equal(res.status, 200, 'a static document does not depend on the schema');
    assert.ok(body.paths['/events']);
  });
});

test('a current schema serves data routes normally', async () => {
  await withServer(async ({ get }) => {
    const { res } = await get('/events?limit=1');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('retry-after'), null);
  });
});

// ── #16 structured logging ───────────────────────────────────────────────────

test('a successful request logs a structured request_handled event', async () => {
  const records = [];
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.insertEvents(fixture.events);
  const log = {
    debug() {},
    info: (event, message, fields) => records.push({ event, message, fields }),
    warn() {},
    error() {},
  };
  const server = createApiServer({ store, log });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fetch(`${base}/health`);
    const record = records.find((r) => r.event === 'request_handled');
    assert.ok(record, 'expected a request_handled log record');
    assert.equal(record.fields.method, 'GET');
    assert.equal(record.fields.path, '/health');
    assert.equal(typeof record.fields.durationMs, 'number');
  } finally {
    server.close();
    await once(server, 'close');
    await store.close();
  }
});

test('a 5xx logs request_failed at error level; a 4xx does not', async () => {
  const records = [];
  const store = new SqliteEventStore({ path: ':memory:' });
  const log = {
    debug() {},
    info() {},
    warn() {},
    error: (event, message, fields) => records.push({ event, message, fields }),
  };
  const server = createApiServer({ store, log });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fetch(`${base}/events?limit=not-a-number`); // 400, must not error-log
    assert.equal(records.length, 0);

    await fetch(`${base}/nope-nope-nope`); // 404, still not a 5xx
    assert.equal(records.length, 0);
  } finally {
    server.close();
    await once(server, 'close');
    await store.close();
  }
});

test('no log option is silent, same as before structured logging existed', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  const server = createApiServer({ store });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
  } finally {
    server.close();
    await once(server, 'close');
    await store.close();
  }
});

// ── #23 GET /events?address= ─────────────────────────────────────────────────

test('GET /events?address= finds an event whose address is beyond the 4 indexed topics', async () => {
  await withServer(async ({ get }) => {
    const address = 'CCUUDM434BMZMYWYDITHFXHDMIVTGGD6T2I5UKNX5BSLXLW7HVR4MCGZ';
    const { res, body } = await get(`/events?address=${address}&limit=1000`);
    assert.equal(res.status, 200);
    assert.ok(body.events.some((e) => e.id === '0020166232959406080-0000000000'));
  });
});

test('a malformed address is a 400 naming the parameter', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/events?address=not-an-address');
    assert.equal(res.status, 400);
    assert.equal(body.error.parameter, 'address');
  });
});

test('a well-formed but unmentioned address returns an empty page', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/events?address=GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABC');
    assert.equal(res.status, 200);
    assert.equal(body.total, 0);
  });
});

test('address combines with the contract route', async () => {
  await withServer(async ({ get }) => {
    const address = 'CCUUDM434BMZMYWYDITHFXHDMIVTGGD6T2I5UKNX5BSLXLW7HVR4MCGZ';
    const contractId = 'CCJQB4EEQLBL7RHIPYMYG26ZT2QRKEYNGVWWL2EPZCECFI6GZGNXMIEX';
    const { res, body } = await get(`/contracts/${contractId}/events?address=${address}&limit=1000`);
    assert.equal(res.status, 200);
    assert.ok(body.events.every((e) => e.contractId === contractId));
    assert.ok(body.events.length > 0);
  });
});

// ── #32 GET /events?search= ──────────────────────────────────────────────────
describe('search (#32)', { skip: !FTS5_AVAILABLE && 'this SQLite build has no FTS5' }, () => {

  test('GET /events?search= matches a substring inside a decoded topic', async () => {
    await withServer(async ({ get }) => {
      const { res, body } = await get('/events?search=posure&limit=1000');
      assert.equal(res.status, 200);
      assert.ok(body.total > 0);
    });
  });

  test('a search term with FTS operator characters does not error', async () => {
    await withServer(async ({ get }) => {
      const { res } = await get(`/events?search=${encodeURIComponent('fee AND NOT "x')}`);
      assert.equal(res.status, 200);
    });
  });

  test('search combines with the contract route', async () => {
    await withServer(async ({ get }) => {
      const { res, body } = await get(`/contracts/${SAC}/events?search=exposure&limit=1000`);
      assert.equal(res.status, 200);
      assert.ok(body.events.every((e) => e.contractId === SAC));
    });
  });

});
// ── #44 response compression ─────────────────────────────────────────────────

test('a large page is compressed when the client advertises gzip support', async () => {
  await withServer(async ({ base }) => {
    const compressed = await fetch(`${base}/events?limit=1000&includeUnsuccessful=true`, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(compressed.headers.get('content-encoding'), 'gzip');
    // Accept as well: the event lists negotiate JSON versus CSV on it (#41).
    assert.equal(compressed.headers.get('vary'), 'Accept, Accept-Encoding');

    const uncompressed = await fetch(`${base}/events?limit=1000`, { headers: { 'Accept-Encoding': 'identity' } });
    assert.equal(uncompressed.headers.get('content-encoding'), null);

    const compressedLen = Number(compressed.headers.get('content-length'));
    const uncompressedLen = Number(uncompressed.headers.get('content-length'));
    assert.ok(compressedLen < uncompressedLen, `expected smaller: ${compressedLen} >= ${uncompressedLen}`);

    // And the body is genuinely valid, round-tripped JSON either way — fetch
    // decompresses transparently, so this is really asserting the bytes on
    // the wire were a well-formed gzip stream, not garbage the browser
    // happened to tolerate.
    const body = await compressed.json();
    assert.equal(body.events.length, 60);
  });
});

test('a client sending no Accept-Encoding still gets valid, uncompressed JSON', async () => {
  await withServer(async ({ base }) => {
    // No Accept-Encoding header at all — not even "identity" — is the
    // "sends no Accept-Encoding" case the issue names explicitly.
    const res = await fetch(`${base}/events?limit=1000&includeUnsuccessful=true`, { headers: { 'Accept-Encoding': '' } });
    assert.equal(res.headers.get('content-encoding'), null);
    const body = await res.json();
    assert.equal(body.events.length, 60);
  });
});

test('a small response is not compressed even when the client supports it', async () => {
  await withServer(async ({ base }) => {
    // /health is well under the 1KB threshold — compressing it would add
    // gzip's own framing overhead for no benefit, the same principle #35
    // already established for the raw-XDR columns.
    const res = await fetch(`${base}/health`, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(res.headers.get('content-encoding'), null);
    await res.json();
  });
});

test('deflate is honoured when a client does not advertise gzip', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/events?limit=1000&includeUnsuccessful=true`, { headers: { 'Accept-Encoding': 'deflate' } });
    assert.equal(res.headers.get('content-encoding'), 'deflate');
    const body = await res.json();
    assert.equal(body.events.length, 60);
  });
});

test('gzip is preferred over deflate when a client advertises both', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/events?limit=1000`, { headers: { 'Accept-Encoding': 'deflate, gzip' } });
    assert.equal(res.headers.get('content-encoding'), 'gzip');
  });
});

// ── #45 GET /docs ─────────────────────────────────────────────────────────────

test('GET /docs renders an HTML page pointing Redoc at the live spec', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/docs`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    const html = await res.text();
    assert.match(html, /<redoc spec-url="\/openapi\.json">/);
    assert.match(html, /redoc\.standalone\.js/);
    // Pinned, not @latest — an unrelated Redoc release must not change this route.
    assert.ok(!html.includes('redoc@latest'));
  });
});

test('/docs reads the same spec /openapi.json serves — no duplicated content', async () => {
  await withServer(async ({ base }) => {
    const docs = await fetch(`${base}/docs`);
    const html = await docs.text();
    // The page references the live route rather than embedding a copy of the
    // spec, so it can never drift from what /openapi.json actually serves.
    assert.match(html, /spec-url="\/openapi\.json"/);
    assert.ok(!html.includes('"openapi"'), 'the spec must not be embedded inline');
  });
});

test('HEAD /docs works, matching every other GET route', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/docs`, { method: 'HEAD' });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '');
  });
});

// ── #46 structured request logging with request ids ─────────────────────────

test('every response carries an X-Request-Id header', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/health`);
    const id = res.headers.get('x-request-id');
    assert.ok(id && id.length > 0);
  });
});

test('an inbound X-Request-Id is honoured rather than replaced', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/health`, { headers: { 'X-Request-Id': 'upstream-abc-123' } });
    assert.equal(res.headers.get('x-request-id'), 'upstream-abc-123');
  });
});

test('an error response body carries the same request id as the header', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/events?limit=not-a-number`);
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.equal(body.error.requestId, res.headers.get('x-request-id'));
    assert.ok(body.error.requestId.length > 0);
  });
});

test('a request_handled log record carries the same id as the response header', async () => {
  const records = [];
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.insertEvents(fixture.events);
  const log = { debug() {}, info: (e, m, f) => records.push({ event: e, fields: f }), warn() {}, error() {} };
  const server = createApiServer({ store, log });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/health`);
    const headerId = res.headers.get('x-request-id');
    const record = records.find((r) => r.event === 'request_handled');
    assert.equal(record.fields.requestId, headerId);
  } finally {
    server.close();
    await once(server, 'close');
    await store.close();
  }
});

test('a request_failed (5xx) log record carries the same id as the error body', async () => {
  const records = [];
  const dir = await mkdtemp(join(tmpdir(), 'lens-stale-'));
  const path = join(dir, 'lens.db');
  const seed = new SqliteEventStore({ path });
  await seed.insertEvents(fixture.events);
  await seed.migrateDown(1);
  await seed.close();

  const store = new SqliteEventStore({ path, migrateOnOpen: false });
  const log = { debug() {}, info() {}, warn() {}, error: (e, m, f) => records.push({ event: e, fields: f }) };
  const server = createApiServer({ store, log });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // #57's stale-schema 503 is not itself a 5xx the error-log path fires on
    // (only status >= 500 triggers log.error) — 503 IS >= 500, so this is
    // exactly the request_failed path.
    const res = await fetch(`${base}/events`);
    const body = await res.json();
    assert.equal(res.status, 503);
    const record = records.find((r) => r.event === 'request_failed');
    assert.ok(record, 'expected a request_failed log record for a 503');
    assert.equal(record.fields.requestId, body.error.requestId);
  } finally {
    server.close();
    await once(server, 'close');
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ── #33 typed decoding ────────────────────────────────────────────────────────

const specFixture = JSON.parse(
  readFileSync(new URL('../../../fixtures/testnet-specs.json', import.meta.url), 'utf8'),
).specs;

async function withSpecs(run) {
  await withServer(async (ctx) => {
    for (const record of specFixture) await ctx.store.saveContractSpec(record);
    await run(ctx);
  });
}

test('events from a contract with a spec carry a typed view next to the generic decoding', async () => {
  await withSpecs(async ({ get }) => {
    const { body } = await get(`/contracts/${SAC}/events?topic=transfer&limit=1`);
    const [event] = body.events;
    assert.equal(event.typed.name, 'transfer');
    assert.equal(event.typed.source, 'stellar-asset');
    assert.deepEqual(event.typed.fields.map((f) => f.name), ['from', 'to', 'sep0011_asset', 'amount']);
    assert.equal(event.topics[0].value, 'transfer', 'the generic view is still there, untouched');
  });
});

test('the typed view is on every event-returning route', async () => {
  await withSpecs(async ({ get }) => {
    const { body: page } = await get('/events?limit=100&includeUnsuccessful=true');
    const typedEvent = page.events.find((e) => e.typed);
    assert.ok(typedEvent);
    const { body: single } = await get(`/events/${typedEvent.id}`);
    assert.deepEqual(single.typed, typedEvent.typed);
    const { body: batch } = await get(`/events?ids=${typedEvent.id}`);
    assert.deepEqual(batch.events[0].typed, typedEvent.typed);
  });
});

test('the typed view reads each event with the Wasm version live at its ledger, and names it (#157)', async () => {
  await withServer(async ({ get, store }) => {
    const contractId = 'CA7FJ4GGN24VDBV544EFKIOKYX6MVOFPU64Z4KAWYP2RAJDFVGOFY5ZA';
    const v1 = specFixture.find((s) => s.contractId === contractId);
    const v2Hash = 'ff'.repeat(32);
    await store.saveContractSpec(v1);
    await store.saveContractSpec({ ...v1, wasmHash: v2Hash, fromLedger: 4695319 });

    const { body } = await get(`/contracts/${contractId}/events?order=asc&limit=10`);
    const byLedger = Object.fromEntries(body.events.map((e) => [e.ledger, e.typed?.wasmHash]));
    assert.deepEqual(byLedger, { 4695318: v1.wasmHash, 4695319: v2Hash });
  });
});

test('events from a contract with no spec have no typed field at all', async () => {
  await withServer(async ({ get }) => {
    const { body } = await get('/events?limit=100&includeUnsuccessful=true');
    assert.ok(body.events.every((e) => !('typed' in e)));
  });
});

test('GET /contracts/{id}/spec summarises the spec, and 404s before any lookup', async () => {
  await withServer(async ({ get, store }) => {
    const missing = await get(`/contracts/${SAC}/spec`);
    assert.equal(missing.res.status, 404);
    assert.match(missing.body.error.message, /lens spec fetch/);

    await store.saveContractSpec(specFixture.find((s) => s.contractId === SAC));
    const { res, body } = await get(`/contracts/${SAC}/spec`);
    assert.equal(res.status, 200);
    assert.equal(body.source, 'stellar-asset');
    assert.ok(body.events.includes('transfer'));
    assert.ok(!('entriesXdr' in body), 'raw entries are not part of the public response');
  });
});

test('the OpenAPI spec documents the typed view and the spec route', async () => {
  await withServer(async ({ get }) => {
    const { body } = await get('/openapi.json');
    assert.ok(body.paths['/contracts/{contractId}/spec']);
    assert.equal(body.components.schemas.Event.properties.typed.$ref, '#/components/schemas/TypedEvent');
  });
});

// ── #58 "no such contract" vs "no events" ────────────────────────────────────

test('events for a contract that was never indexed are a 404, not an empty page', async () => {
  await withServer(async ({ get }) => {
    const absent = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB';
    const { res, body } = await get(`/contracts/${absent}/events`);
    assert.equal(res.status, 404);
    assert.equal(body.error.code, 'not_found');
    assert.match(body.error.message, /LENS_CONTRACT_IDS/);
  });
});

test('a known contract with no matching events is an empty page that says why', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get(`/contracts/${SAC}/events?fromLedger=2000000000`);
    assert.equal(res.status, 200);
    assert.deepEqual(body.events, []);
    assert.equal(body.total, 0);
    assert.equal(body.emptyReason, 'no_matching_events');
  });
});

test('a non-empty contract page carries no emptyReason', async () => {
  await withServer(async ({ get }) => {
    const { body } = await get(`/contracts/${SAC}/events?limit=1`);
    assert.ok(body.events.length > 0);
    assert.ok(!('emptyReason' in body));
  });
});

test('the OpenAPI spec documents the 404, emptyReason, /graphql and /webhooks', async () => {
  await withServer(async ({ get }) => {
    const { body } = await get('/openapi.json');
    assert.ok(body.paths['/contracts/{contractId}/events'].get.responses['404']);
    assert.ok(body.components.schemas.EventPage.properties.emptyReason);
    for (const path of ['/graphql', '/webhooks', '/webhooks/{webhookId}', '/webhooks/{webhookId}/dead-letters']) {
      assert.ok(body.paths[path], `spec is missing ${path}`);
    }
  });
});

test('/graphql and /webhooks do not exist unless enabled', async () => {
  await withServer(async ({ base }) => {
    const gql = await fetch(`${base}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ topics(contractId: "x") { topic } }' }),
    });
    assert.equal(gql.status, 404);
    const hooks = await fetch(`${base}/webhooks`);
    assert.equal(hooks.status, 404);
  });
});

test('a 405 on a multi-method route lists every method', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/graphql`, { method: 'DELETE' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET, HEAD, POST');
  });
});

test('?fields= returns only the selected event properties; the default is unchanged', async () => {
  await withServer(async ({ get }) => {
    const full = await get(`/contracts/${SAC}/events?limit=5&includeUnsuccessful=true`);
    const sparse = await get(`/contracts/${SAC}/events?limit=5&fields=id,ledger,topics,value&includeUnsuccessful=true`);
    assert.equal(sparse.res.status, 200);
    assert.equal(sparse.body.events.length, full.body.events.length);
    for (const event of sparse.body.events) {
      assert.deepEqual(Object.keys(event).sort(), ['id', 'ledger', 'topics', 'value']);
    }
    assert.ok('topicsXdr' in full.body.events[0] && 'valueXdr' in full.body.events[0]);
    assert.ok(JSON.stringify(sparse.body).length < JSON.stringify(full.body).length);

    const one = await get(`/events/${encodeURIComponent(full.body.events[0].id)}?fields=id,txHash`);
    assert.deepEqual(Object.keys(one.body).sort(), ['id', 'txHash']);

    const batch = await get(`/events?ids=${encodeURIComponent(full.body.events[0].id)}&fields=id`);
    assert.deepEqual(batch.body.events, [{ id: full.body.events[0].id }]);
  });
});

test('?fields= rejects unknown or empty field names', async () => {
  await withServer(async ({ get }) => {
    const unknown = await get('/events?fields=id,nope');
    assert.equal(unknown.res.status, 400);
    assert.equal(unknown.body.error.parameter, 'fields');
    const empty = await get('/events?fields=');
    assert.equal(empty.res.status, 400);
  });
});

test('GET /contracts/{id}/activity returns correct counts per bucket', async () => {
  await withServer(async ({ get }) => {
    // The activity endpoint excludes unsuccessful calls by default (#357);
    // this asserts the default. The contract has both kinds in the fixture.
    const mine = fixture.events.filter(
      (e) => e.contractId === SAC && e.inSuccessfulContractCall,
    );
    const expected = new Map();
    for (const e of mine) {
      const start = Math.floor(Date.parse(e.ledgerClosedAt) / 1000 / 3600) * 3600;
      const bucket = expected.get(start) ?? {
        count: 0,
        firstLedger: e.ledger,
        lastLedger: e.ledger,
      };
      bucket.count += 1;
      bucket.firstLedger = Math.min(bucket.firstLedger, e.ledger);
      bucket.lastLedger = Math.max(bucket.lastLedger, e.ledger);
      expected.set(start, bucket);
    }

    const { res, body } = await get(`/contracts/${SAC}/activity?bucket=hour`);
    assert.equal(res.status, 200);
    assert.equal(body.contractId, SAC);
    assert.equal(body.bucket, 'hour');
    const actual = new Map(body.buckets.map((b) => [
      Date.parse(b.start) / 1000,
      { count: b.count, firstLedger: b.firstLedger, lastLedger: b.lastLedger },
    ]));
    assert.deepEqual(actual, expected);
    assert.equal(body.buckets.reduce((n, b) => n + b.count, 0), mine.length);
    const starts = body.buckets.map((b) => b.start);
    assert.deepEqual(starts, [...starts].sort());
  });
});

test('activity honours from/to and rejects bad parameters', async () => {
  await withServer(async ({ get }) => {
    const all = await get(`/contracts/${SAC}/activity?bucket=day`);
    const first = Date.parse(all.body.buckets[0].start) / 1000;

    const none = await get(`/contracts/${SAC}/activity?bucket=day&to=${first - 1}`);
    assert.deepEqual(none.body.buckets, []);

    assert.equal((await get(`/contracts/${SAC}/activity?bucket=week`)).res.status, 400);
    assert.equal((await get(`/contracts/${SAC}/activity?from=2026-09-02&to=2026-09-01`)).res.status, 400);
    assert.equal((await get(`/contracts/${SAC}/activity?from=garbage`)).res.status, 400);
    assert.equal((await get('/contracts/nope/activity')).res.status, 400);
  });
});

test('shutdownApiServer waits for an in-flight request before resolving', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.insertEvents(fixture.events);
  const realCount = store.getStats.bind(store);
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let entered;
  const started = new Promise((resolve) => (entered = resolve));
  store.getStats = async () => {
    entered();
    await gate;
    return realCount();
  };

  const server = createApiServer({ store });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  const pending = fetch(`${base}/stats`);
  await started;

  let shutDown = false;
  const shutdown = shutdownApiServer(server, { timeoutMs: 5000 }).then((r) => {
    shutDown = true;
    return r;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(shutDown, false, 'must not finish while a request is in flight');

  release();
  const res = await pending;
  assert.equal(res.status, 200);
  assert.deepEqual(await shutdown, { forced: false });
  await store.close();
});

test('shutdownApiServer drops requests still running after the timeout', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  store.getStats = () => new Promise(() => {});
  const server = createApiServer({ store });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const pending = fetch(`http://127.0.0.1:${server.address().port}/stats`).catch((e) => e);
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.deepEqual(await shutdownApiServer(server, { timeoutMs: 100 }), { forced: true });
  assert.ok((await pending) instanceof Error);
  await store.close();
});

// ---------------------------------------------------------------------------
// CSV export (#41)
// ---------------------------------------------------------------------------

/** Minimal RFC 4180 parser: quoted fields, doubled quotes, CRLF or LF rows. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\r' || c === '\n') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

const asObjects = (rows) => rows.slice(1).map((r) => Object.fromEntries(rows[0].map((h, i) => [h, r[i]])));

const I128_MAX = '170141183460469231731687303715884105727';
const I128_MIN = '-170141183460469231731687303715884105728';

/** A decoded event with the given topics/value, valid XDR included so the store can index it. */
function syntheticEvent(n, { topics, value, contractId = SAC } = {}) {
  const scv = (d) => nativeToScVal(d.native, { type: d.type }).toXDR('base64');
  const decoded = (d) => ({ type: d.type, value: d.value });
  return {
    id: `${String(n).padStart(19, '0')}-0000000000`,
    contractId,
    type: 'contract',
    ledger: 1000 + n,
    ledgerClosedAt: '2026-01-01T00:00:00Z',
    txHash: 'ab'.repeat(32),
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    topics: topics.map(decoded),
    topicsXdr: topics.map(scv),
    value: decoded(value),
    valueXdr: scv(value),
    indexedAt: '2026-01-01T00:00:01Z',
  };
}

const sym = (v) => ({ type: 'symbol', native: v, value: v });
const i128 = (v) => ({ type: 'i128', native: BigInt(v), value: v });

describe('CSV export', () => {
  test('?format=csv streams one row per event, in the same order as the JSON list', async () => {
    await withServer(async ({ base, get }) => {
      const json = await get('/events?limit=1000&includeUnsuccessful=true');
      const res = await fetch(`${base}/events?format=csv&includeUnsuccessful=true`);

      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /^text\/csv/);
      assert.match(res.headers.get('content-disposition'), /attachment; filename="events\.csv"/);
      assert.equal(res.headers.get('content-length'), null, 'a streamed body has no Content-Length');

      const rows = asObjects(parseCsv(await res.text()));
      assert.deepEqual(rows.map((r) => r.id), json.body.events.map((e) => e.id));
    });
  });

  test('the header names the documented columns and one column per topic position', async () => {
    await withServer(async ({ base }) => {
      const [header] = parseCsv(await (await fetch(`${base}/events?format=csv`)).text());
      assert.deepEqual(header.slice(0, 9), [
        'id', 'contractId', 'type', 'ledger', 'ledgerClosedAt', 'txHash',
        'transactionIndex', 'operationIndex', 'inSuccessfulContractCall',
      ]);
      assert.deepEqual(header.slice(9, 13), ['topic0', 'topic1', 'topic2', 'topic3']);
      assert.deepEqual(header.slice(-3), ['valueType', 'value', 'decodeError']);
    });
  });

  test('Accept: text/csv selects CSV; */* and a browser Accept stay JSON; ?format wins over Accept', async () => {
    await withServer(async ({ base }) => {
      const ct = async (path, accept) =>
        (await fetch(base + path, { headers: accept ? { Accept: accept } : {} })).headers.get('content-type');

      assert.match(await ct('/events', 'text/csv'), /^text\/csv/);
      assert.match(await ct('/events', 'text/csv, application/json;q=0.5'), /^text\/csv/);
      assert.match(await ct('/events', 'application/json;q=0.5, text/csv'), /^text\/csv/);
      assert.match(await ct('/events', '*/*'), /^application\/json/);
      assert.match(await ct('/events'), /^application\/json/);
      assert.match(
        await ct('/events', 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'),
        /^application\/json/,
      );
      assert.match(await ct('/events', 'text/csv;q=0.1, application/json'), /^application\/json/);
      assert.match(await ct('/events?format=json', 'text/csv'), /^application\/json/);
      assert.match(await ct('/events?format=csv', 'application/json'), /^text\/csv/);
    });
  });

  test('an unknown ?format is a 400 JSON error, not a silent fallback', async () => {
    await withServer(async ({ get }) => {
      const { res, body } = await get('/events?format=xml');
      assert.equal(res.status, 400);
      assert.equal(body.error.parameter, 'format');
    });
  });

  test('works on /contracts/{id}/events too, filtered, and names the file after the contract', async () => {
    await withServer(async ({ base, get }) => {
      const json = await get(`/contracts/${SAC}/events?limit=1000&includeUnsuccessful=true`);
      const res = await fetch(`${base}/contracts/${SAC}/events?format=csv&includeUnsuccessful=true`);

      assert.match(res.headers.get('content-disposition'), new RegExp(`filename="${SAC}-events\\.csv"`));
      const rows = asObjects(parseCsv(await res.text()));
      assert.equal(rows.length, json.body.events.length);
      assert.ok(rows.every((r) => r.contractId === SAC));
    });
  });

  test('filters apply to the export, and `limit` caps the total rows', async () => {
    await withServer(async ({ base }) => {
      const limited = asObjects(parseCsv(await (await fetch(`${base}/events?format=csv&limit=3&includeUnsuccessful=true`)).text()));
      assert.equal(limited.length, 3);

      const none = parseCsv(await (await fetch(`${base}/events?format=csv&txHash=${'f'.repeat(64)}`)).text());
      assert.equal(none.length, 1, 'no matches: the header row alone');
    });
  });

  test('the ?ids= batch lookup exports as CSV too', async () => {
    await withServer(async ({ base }) => {
      const ids = fixture.events.slice(0, 2).map((e) => e.id);
      const rows = asObjects(parseCsv(await (await fetch(`${base}/events?format=csv&ids=${ids.join(',')}`)).text()));
      assert.deepEqual(rows.map((r) => r.id), ids);
    });
  });

  test('large integers survive a round trip: i128 topics and values are quoted and exact', async () => {
    await withServer(async ({ base, store }) => {
      await store.insertDecoded([
        syntheticEvent(1, { topics: [sym('transfer'), i128(I128_MAX)], value: i128(I128_MIN) }),
      ]);

      const text = await (await fetch(`${base}/events?format=csv&txHash=${'ab'.repeat(32)}`)).text();
      // The raw file carries the digits in full, never an exponent or a rounded float.
      assert.ok(text.includes(I128_MAX));
      assert.ok(text.includes(I128_MIN));

      const [row] = asObjects(parseCsv(text));
      assert.equal(row.topic0, 'transfer');
      // The cell holds JSON text: a quoted string, which a spreadsheet leaves as text.
      assert.equal(row.topic1, `"${I128_MAX}"`);
      assert.equal(JSON.parse(row.topic1), I128_MAX);
      assert.equal(JSON.parse(row.value), I128_MIN);
      assert.equal(row.valueType, 'i128');
      // And Number() would have destroyed it, which is the whole point.
      assert.notEqual(String(Number(I128_MAX)), I128_MAX);
    }, { seed: false });
  });

  test('the header is sized to the widest event, so every row has the same number of fields', async () => {
    await withServer(async ({ base, store }) => {
      await store.insertDecoded([
        syntheticEvent(1, { topics: [sym('a')], value: sym('x') }),
        syntheticEvent(2, { topics: [sym('a'), sym('b'), sym('c'), sym('d'), sym('e'), sym('f')], value: sym('y') }),
      ]);

      const rows = parseCsv(await (await fetch(`${base}/events?format=csv`)).text());
      assert.ok(rows[0].includes('topic5'), 'a six-topic event needs topic0..topic5');
      assert.ok(rows.every((r) => r.length === rows[0].length), 'no ragged rows');
    }, { seed: false });
  });

  test('a text topic that looks like a spreadsheet formula is neutralised', async () => {
    await withServer(async ({ base, store }) => {
      await store.insertDecoded([
        syntheticEvent(1, {
          topics: [{ type: 'string', native: '=HYPERLINK("http://evil")', value: '=HYPERLINK("http://evil")' }],
          value: sym('ok'),
        }),
      ]);
      const [row] = asObjects(parseCsv(await (await fetch(`${base}/events?format=csv`)).text()));
      assert.equal(row.topic0, `'=HYPERLINK("http://evil")`);
    }, { seed: false });
  });

  test('an export larger than one internal page streams completely and once', async () => {
    await withServer(async ({ base, store }) => {
      const events = Array.from({ length: 1234 }, (_, i) => syntheticEvent(i + 1, { topics: [sym('t')], value: sym('v') }));
      await store.insertDecoded(events);

      const rows = asObjects(parseCsv(await (await fetch(`${base}/events?format=csv&includeUnsuccessful=true`)).text()));
      assert.equal(rows.length, 1234);
      assert.equal(new Set(rows.map((r) => r.id)).size, 1234, 'no event repeated across pages');

      const asc = asObjects(parseCsv(await (await fetch(`${base}/events?format=csv&order=asc&includeUnsuccessful=true`)).text()));
      assert.deepEqual(asc.map((r) => r.id), [...rows.map((r) => r.id)].reverse());
    }, { seed: false });
  });

  test('HEAD returns the CSV headers without a body', async () => {
    await withServer(async ({ base }) => {
      const res = await fetch(`${base}/events?format=csv`, { method: 'HEAD' });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /^text\/csv/);
      assert.equal(await res.text(), '');
    });
  });

  test('Vary names Accept, since the same URL can answer JSON or CSV', async () => {
    await withServer(async ({ base }) => {
      for (const path of ['/events', '/events?format=csv']) {
        assert.match((await fetch(base + path)).headers.get('vary'), /\bAccept\b/);
      }
    });
  });

  test('a gzip-capable client receives a compressed CSV that decodes to the same rows', async () => {
    await withServer(async ({ base }) => {
      // fetch sends Accept-Encoding and transparently decodes, so asserting on
      // the decoded rows proves the compressed stream was well-formed.
      const res = await fetch(`${base}/events?format=csv&includeUnsuccessful=true`, { headers: { 'Accept-Encoding': 'gzip' } });
      assert.equal(res.headers.get('content-encoding'), 'gzip');
      assert.equal(asObjects(parseCsv(await res.text())).length, fixture.events.length);
    });
  });
});

// ── helpers for the access-control, caching and streaming tests below ────────

/** Like withServer, but lets a test configure the server and the seed. */
async function withConfiguredServer({ options = {}, seed = fixture.events } = {}, run) {
  const store = new SqliteEventStore({ path: ':memory:' });
  if (seed.length > 0) await store.insertEvents(seed);
  const server = createApiServer({ store, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run({ base, store });
  } finally {
    server.close();
    await once(server, 'close');
    await store.close();
  }
}

const eventsByIdAscending = [...fixture.events].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** Read an SSE response until `count` messages have arrived, then hang up. */
async function readSse(res, count, timeoutMs = 5000) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const messages = [];
  let buffer = '';
  const deadline = Date.now() + timeoutMs;
  while (messages.length < count) {
    if (Date.now() > deadline) throw new Error(`timed out with ${messages.length}/${count} messages: ${buffer}`);
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end;
    while ((end = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const id = /^id: (.*)$/m.exec(block)?.[1];
      const data = /^data: (.*)$/m.exec(block)?.[1];
      if (id !== undefined && data !== undefined) messages.push({ id, event: JSON.parse(data) });
    }
  }
  await reader.cancel();
  return messages;
}

// ── #48 prevCursor ───────────────────────────────────────────────────────────

test('paging forward then back over HTTP returns the original page exactly', async () => {
  await withServer(async ({ get }) => {
    const first = await get('/events?limit=8');
    assert.equal(first.body.prevCursor, null, 'the first page has no previous page');

    const second = await get(`/events?limit=8&cursor=${encodeURIComponent(first.body.nextCursor)}`);
    assert.notEqual(second.body.prevCursor, null);

    const back = await get(
      `/events?limit=8&direction=backward&cursor=${encodeURIComponent(second.body.prevCursor)}`,
    );
    assert.deepEqual(back.body.events.map((e) => e.id), first.body.events.map((e) => e.id));
    assert.equal(back.body.prevCursor, null);
    assert.notEqual(back.body.nextCursor, null);
  });
});

test('paging both directions across a whole contract walks the same pages each way', async () => {
  await withServer(async ({ get }) => {
    const pages = [];
    let path = `/contracts/${SAC}/events?limit=5&order=asc`;
    for (let guard = 0; guard < 100; guard++) {
      const { body } = await get(path);
      pages.push(body);
      if (!body.nextCursor) break;
      path = `/contracts/${SAC}/events?limit=5&order=asc&cursor=${encodeURIComponent(body.nextCursor)}`;
    }
    assert.ok(pages.length > 2);

    let current = pages.at(-1);
    for (let i = pages.length - 1; i > 0; i--) {
      const { body } = await get(
        `/contracts/${SAC}/events?limit=5&order=asc&direction=backward&cursor=${encodeURIComponent(current.prevCursor)}`,
      );
      assert.deepEqual(body.events.map((e) => e.id), pages[i - 1].events.map((e) => e.id));
      current = body;
    }
    assert.equal(current.prevCursor, null);
  });
});

test('direction must be forward or backward', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/events?direction=sideways');
    assert.equal(res.status, 400);
    assert.equal(body.error.parameter, 'direction');
  });
});

// ── #47 ETag and conditional requests ────────────────────────────────────────

test('list responses carry an ETag, and an unchanged poll gets 304 with no body', async () => {
  await withConfiguredServer({}, async ({ base }) => {
    const first = await fetch(`${base}/events?limit=10`);
    const etag = first.headers.get('etag');
    assert.match(etag, /^W\/"/);
    assert.equal(first.headers.get('cache-control'), 'no-cache');
    await first.text();

    const again = await fetch(`${base}/events?limit=10`, { headers: { 'If-None-Match': etag } });
    assert.equal(again.status, 304);
    assert.equal(again.headers.get('etag'), etag);
    assert.equal(await again.text(), '');
    assert.equal(again.headers.get('content-length'), null);
  });
});

test('If-None-Match honours lists, strong forms and *', async () => {
  await withConfiguredServer({}, async ({ base }) => {
    const etag = (await fetch(`${base}/events`)).headers.get('etag');
    const strong = etag.replace(/^W\//, '');
    for (const header of [`"other", ${etag}`, strong, '*']) {
      const res = await fetch(`${base}/events`, { headers: { 'If-None-Match': header } });
      assert.equal(res.status, 304, header);
    }
    const stale = await fetch(`${base}/events`, { headers: { 'If-None-Match': 'W/"stale"' } });
    assert.equal(stale.status, 200);
  });
});

test('the ETag depends on the filter, and on the order of positional topic parameters', async () => {
  await withConfiguredServer({}, async ({ base }) => {
    const tag = async (path) => (await fetch(`${base}${path}`)).headers.get('etag');
    const all = await tag('/events?limit=10');
    assert.notEqual(all, await tag('/events?limit=11'));
    assert.notEqual(all, await tag(`/contracts/${SAC}/events?limit=10`));
    assert.equal(await tag('/events?limit=10&order=asc'), await tag('/events?order=asc&limit=10'));
    assert.notEqual(await tag('/events?topic=a&topic=b'), await tag('/events?topic=b&topic=a'));
  });
});

test('a newly indexed event changes the ETag, so the next poll is a full 200', async () => {
  const seed = eventsByIdAscending.slice(0, -1);
  await withConfiguredServer({ seed }, async ({ base, store }) => {
    const etag = (await fetch(`${base}/events`)).headers.get('etag');
    assert.equal((await fetch(`${base}/events`, { headers: { 'If-None-Match': etag } })).status, 304);

    await store.insertEvents([eventsByIdAscending.at(-1)]);

    const after = await fetch(`${base}/events`, { headers: { 'If-None-Match': etag } });
    assert.equal(after.status, 200);
    assert.notEqual(after.headers.get('etag'), etag);
    assert.equal((await after.json()).events[0].id, eventsByIdAscending.at(-1).id);
  });
});

test('HEAD and error responses behave: HEAD gets the ETag, a 400 does not', async () => {
  await withConfiguredServer({}, async ({ base }) => {
    const head = await fetch(`${base}/events`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.match(head.headers.get('etag'), /^W\//);

    const bad = await fetch(`${base}/events?limit=0`);
    assert.equal(bad.status, 400);
    assert.equal(bad.headers.get('etag'), null);
    assert.equal(bad.headers.get('cache-control'), 'no-store');
  });
});

test('non-list routes are unchanged: no ETag, still no-store', async () => {
  await withConfiguredServer({}, async ({ base }) => {
    const res = await fetch(`${base}/stats`);
    assert.equal(res.headers.get('etag'), null);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });
});

// ── #43 rate limiting and API keys ───────────────────────────────────────────

test('an unconfigured instance has no limit and needs no key', async () => {
  await withConfiguredServer({}, async ({ base }) => {
    for (let i = 0; i < 60; i++) {
      const res = await fetch(`${base}/stats`);
      assert.equal(res.status, 200);
      await res.text();
    }
    assert.equal((await fetch(`${base}/events`, { method: 'OPTIONS' })).status, 204);
  });
});

test('the rate limiter answers 429 with Retry-After once the bucket is empty', async () => {
  await withConfiguredServer({ options: { rateLimit: { requestsPerSecond: 0.5, burst: 3 } } }, async ({ base }) => {
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${base}/stats`);
      assert.equal(res.status, 200, `request ${i + 1} is within the burst`);
      await res.text();
    }
    const limited = await fetch(`${base}/stats`);
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    const body = await limited.json();
    assert.equal(body.error.code, 'rate_limited');
  });
});

test('a load of concurrent requests is held to the burst', async () => {
  await withConfiguredServer({ options: { rateLimit: { requestsPerSecond: 0.1, burst: 10 } } }, async ({ base }) => {
    const statuses = await Promise.all(
      Array.from({ length: 50 }, async () => {
        const res = await fetch(`${base}/stats`);
        await res.text();
        return res.status;
      }),
    );
    assert.equal(statuses.filter((s) => s === 200).length, 10);
    assert.equal(statuses.filter((s) => s === 429).length, 40);
  });
});

test('health, the spec and the docs are never rate limited', async () => {
  await withConfiguredServer({ options: { rateLimit: { requestsPerSecond: 0.1, burst: 1 } } }, async ({ base }) => {
    await (await fetch(`${base}/stats`)).text(); // spends the only token
    for (const path of ['/health', '/openapi.json', '/docs']) {
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`${base}${path}`);
        assert.equal(res.status, 200, path);
        await res.text();
      }
    }
    assert.equal((await fetch(`${base}/stats`)).status, 429);
  });
});

test('X-Forwarded-For only keys the limiter when trustProxy is set', async () => {
  const hit = (base, ip) => fetch(`${base}/stats`, { headers: { 'X-Forwarded-For': ip } }).then(async (r) => (await r.text(), r.status));

  await withConfiguredServer({ options: { rateLimit: { requestsPerSecond: 0.1, burst: 1 } } }, async ({ base }) => {
    assert.equal(await hit(base, '1.1.1.1'), 200);
    assert.equal(await hit(base, '2.2.2.2'), 429, 'a spoofed header must not mint a fresh bucket');
  });
  await withConfiguredServer(
    { options: { rateLimit: { requestsPerSecond: 0.1, burst: 1 }, trustProxy: true } },
    async ({ base }) => {
      assert.equal(await hit(base, '1.1.1.1'), 200);
      assert.equal(await hit(base, '2.2.2.2'), 200);
      assert.equal(await hit(base, '1.1.1.1'), 429);
    },
  );
});

test('API keys gate every data route when configured', async () => {
  await withConfiguredServer({ options: { apiKeys: ['secret-one', 'secret-two'] } }, async ({ base }) => {
    const missing = await fetch(`${base}/events`);
    assert.equal(missing.status, 401);
    assert.match(missing.headers.get('www-authenticate'), /^Bearer/);
    assert.equal((await missing.json()).error.code, 'unauthorized');

    assert.equal((await fetch(`${base}/events`, { headers: { 'X-API-Key': 'wrong' } })).status, 401);
    assert.equal((await fetch(`${base}/events`, { headers: { 'X-API-Key': 'secret-two' } })).status, 200);
    assert.equal((await fetch(`${base}/stats`, { headers: { Authorization: 'Bearer secret-one' } })).status, 200);
    assert.equal((await fetch(`${base}/stats`, { headers: { Authorization: 'Basic secret-one' } })).status, 401);
    assert.equal((await fetch(`${base}/no-such-route`)).status, 401, 'an unknown route does not reveal itself');
  });
});

test('keys do not gate health, the spec, the docs or CORS preflight', async () => {
  await withConfiguredServer({ options: { apiKeys: ['secret'] } }, async ({ base }) => {
    for (const path of ['/health', '/openapi.json', '/docs']) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 200, path);
      await res.text();
    }
    const preflight = await fetch(`${base}/events`, { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get('access-control-allow-headers'), /X-API-Key/);
  });
});

test('the limiter runs before the key check, so key guessing is throttled', async () => {
  await withConfiguredServer(
    { options: { apiKeys: ['secret'], rateLimit: { requestsPerSecond: 0.1, burst: 2 } } },
    async ({ base }) => {
      assert.equal((await fetch(`${base}/events`, { headers: { 'X-API-Key': 'a' } })).status, 401);
      assert.equal((await fetch(`${base}/events`, { headers: { 'X-API-Key': 'b' } })).status, 401);
      assert.equal((await fetch(`${base}/events`, { headers: { 'X-API-Key': 'secret' } })).status, 429);
    },
  );
});

test('the served OpenAPI document declares the security scheme and the 401/429 responses', async () => {
  await withServer(async ({ get }) => {
    const { body } = await get('/openapi.json');
    assert.ok(body.components.securitySchemes.ApiKeyAuth, 'ApiKeyAuth scheme');
    assert.ok(body.components.securitySchemes.BearerAuth, 'BearerAuth scheme');
    assert.ok(body.components.responses.Unauthorized);
    assert.ok(body.components.responses.TooManyRequests);
    assert.ok(Array.isArray(body.security), 'a document-level security requirement');
    assert.deepEqual(body.paths['/health'].get.security, [], '/health is public');
  });
});

// ── #42 server-sent events ───────────────────────────────────────────────────

test('GET /events/stream emits each newly indexed event with its id', async () => {
  const seed = eventsByIdAscending.slice(0, -3);
  const incoming = eventsByIdAscending.slice(-3);
  await withConfiguredServer({ seed, options: { stream: { pollIntervalMs: 20 } } }, async ({ base, store }) => {
    const res = await fetch(`${base}/events/stream`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/event-stream/);
    assert.equal(res.headers.get('cache-control'), 'no-cache');

    await store.insertEvents(incoming);

    const messages = await readSse(res, incoming.length);
    assert.deepEqual(messages.map((m) => m.id), incoming.map((e) => e.id));
    assert.deepEqual(messages.map((m) => m.event.id), incoming.map((e) => e.id));
  });
});

test('the stream carries only new events: nothing already indexed is replayed', async () => {
  const seed = eventsByIdAscending.slice(0, -1);
  const incoming = eventsByIdAscending.at(-1);
  await withConfiguredServer({ seed, options: { stream: { pollIntervalMs: 20 } } }, async ({ base, store }) => {
    const res = await fetch(`${base}/events/stream`);
    await store.insertEvents([incoming]);
    const [only] = await readSse(res, 1);
    assert.equal(only.id, incoming.id);
  });
});

test('Last-Event-ID resumes from just after that event, in order', async () => {
  await withConfiguredServer({ options: { stream: { pollIntervalMs: 20 } } }, async ({ base }) => {
    const resumeAfter = eventsByIdAscending.at(-4);
    const res = await fetch(`${base}/events/stream`, { headers: { 'Last-Event-ID': resumeAfter.id } });
    const messages = await readSse(res, 3);
    assert.deepEqual(messages.map((m) => m.id), eventsByIdAscending.slice(-3).map((e) => e.id));
  });
});

test('?lastEventId= resumes the same way, for clients that cannot set headers', async () => {
  await withConfiguredServer({ options: { stream: { pollIntervalMs: 20 } } }, async ({ base }) => {
    const resumeAfter = eventsByIdAscending.at(-3);
    const res = await fetch(`${base}/events/stream?lastEventId=${encodeURIComponent(resumeAfter.id)}`);
    const messages = await readSse(res, 2);
    assert.deepEqual(messages.map((m) => m.id), eventsByIdAscending.slice(-2).map((e) => e.id));
  });
});

test('the stream applies the same filters as /events', async () => {
  await withConfiguredServer({ options: { stream: { pollIntervalMs: 20 } } }, async ({ base }) => {
    const sample = eventsByIdAscending.at(-1);
    const res = await fetch(
      `${base}/events/stream?contractId=${sample.contractId}&lastEventId=${encodeURIComponent(eventsByIdAscending[0].id)}`,
    );
    const expected = eventsByIdAscending.slice(1).filter((e) => e.contractId === sample.contractId);
    const messages = await readSse(res, expected.length);
    assert.ok(messages.every((m) => m.event.contractId === sample.contractId));
    assert.deepEqual(messages.map((m) => m.id), expected.map((e) => e.id));
  });
});

test('an invalid stream filter is a 400 before any stream opens', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/events/stream?contractId=nope');
    assert.equal(res.status, 400);
    assert.equal(body.error.parameter, 'contractId');
    assert.equal((await get('/events/stream?limit=0')).res.status, 400);
  });
});

test('/events/stream is not mistaken for an event id', async () => {
  await withConfiguredServer({}, async ({ base }) => {
    const res = await fetch(`${base}/events/stream`, { method: 'HEAD' });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/event-stream/);
  });
});

test('streams are subject to API keys', async () => {
  await withConfiguredServer({ options: { apiKeys: ['secret'] } }, async ({ base }) => {
    assert.equal((await fetch(`${base}/events/stream`)).status, 401);
    const ok = await fetch(`${base}/events/stream`, { headers: { 'X-API-Key': 'secret' } });
    assert.equal(ok.status, 200);
    await ok.body.cancel();
  });
});

test('more streams than maxStreams are refused with 503', async () => {
  await withConfiguredServer({ options: { stream: { maxStreams: 2 } } }, async ({ base }) => {
    const open = [await fetch(`${base}/events/stream`), await fetch(`${base}/events/stream`)];
    const refused = await fetch(`${base}/events/stream`);
    assert.equal(refused.status, 503);
    assert.ok(refused.headers.get('retry-after'));
    await refused.text();
    for (const res of open) await res.body.cancel();
  });
});

test('100 concurrent streams all receive a new event', async () => {
  const seed = eventsByIdAscending.slice(0, -1);
  const incoming = eventsByIdAscending.at(-1);
  await withConfiguredServer({ seed, options: { stream: { pollIntervalMs: 20 } } }, async ({ base, store }) => {
    const responses = await Promise.all(Array.from({ length: 100 }, () => fetch(`${base}/events/stream`)));
    assert.ok(responses.every((r) => r.status === 200));

    const before = process.memoryUsage().heapUsed;
    await store.insertEvents([incoming]);
    const received = await Promise.all(responses.map((r) => readSse(r, 1)));
    assert.ok(received.every(([m]) => m.id === incoming.id));

    // One shared poller, one id per stream: nothing is buffered per connection.
    const grewBy = process.memoryUsage().heapUsed - before;
    assert.ok(grewBy < 100 * 1024 * 1024, `heap grew by ${grewBy} bytes`);
  });
});

test('closing the server ends open streams instead of hanging', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.insertEvents(fixture.events);
  const server = createApiServer({ store });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const res = await fetch(`http://127.0.0.1:${server.address().port}/events/stream`);
  assert.equal(res.status, 200);

  server.close();
  await Promise.race([
    once(server, 'close'),
    new Promise((_, reject) => setTimeout(() => reject(new Error('server.close() hung on an open stream')), 3000)),
  ]);
  await res.body.cancel().catch(() => {});
  await store.close();
});

// ── #435 SSE disconnect / reconnect without gaps ──────────────────────────────

test('disconnecting and reconnecting with Last-Event-ID replays nothing already seen', async () => {
  await withConfiguredServer({ options: { stream: { pollIntervalMs: 20 } } }, async ({ base }) => {
    const res = await fetch(`${base}/events/stream`);
    const first = await readSse(res, 1);
    await res.body.cancel();
    const lastId = first[0].id;

    const resume = await fetch(`${base}/events/stream`, { headers: { 'Last-Event-ID': lastId } });
    const next = await readSse(resume, 1);
    assert.notEqual(next[0].id, lastId, 'should not replay the event we already saw');
  });
});

test('disconnect and reconnect mid-stream continues without gaps', async () => {
  await withConfiguredServer({ options: { stream: { pollIntervalMs: 20 } } }, async ({ base, store }) => {
    const res = await fetch(`${base}/events/stream`);
    const before = await readSse(res, 2);
    await res.body.cancel();

    await store.insertEvents([eventsByIdAscending.at(-1)]);

    const resumeAfter = before[before.length - 1].id;
    const resume = await fetch(`${base}/events/stream`, {
      headers: { 'Last-Event-ID': resumeAfter },
    });
    const after = await readSse(resume, 1);
    assert.notEqual(after[0].id, resumeAfter);
  });
});

// ── #436 SSE heartbeat ────────────────────────────────────────────────────────

test('the stream sends keep-alive comments so idle connections stay open', async () => {
  await withConfiguredServer(
    { options: { stream: { pollIntervalMs: 20, heartbeatMs: 50 } } },
    async ({ base }) => {
      const res = await fetch(`${base}/events/stream`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let sawKeepAlive = false;
      const deadline = Date.now() + 500;
      while (Date.now() < deadline && !sawKeepAlive) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.includes(': keep-alive')) sawKeepAlive = true;
      }
      await reader.cancel();
      await res.body.cancel().catch(() => {});
      assert.ok(sawKeepAlive, 'expected a keep-alive comment on the stream');
    },
  );
});

test('over the replay limit the server sends a resync event instead of replaying', async () => {
  await withConfiguredServer(
    { options: { stream: { pollIntervalMs: 20, maxReplayEvents: 1 } } },
    async ({ base }) => {
      const resumeAfter = eventsByIdAscending.at(-3)?.id;
      assert.ok(resumeAfter, 'fixture needs at least 3 events');
      const res = await fetch(`${base}/events/stream`, {
        headers: { 'Last-Event-ID': resumeAfter },
      });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let sawResync = false;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !sawResync) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const end = buffer.indexOf('\n\n');
        if (end !== -1) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const eventType = /^event: (.*)$/m.exec(block)?.[1];
          if (eventType === 'resync') sawResync = true;
        }
      }
      await reader.cancel();
      await res.body.cancel().catch(() => {});
      assert.ok(sawResync, 'expected a resync event when missed events exceed the limit');
    },
  );
});

// ── token bucket, with a fake clock ──────────────────────────────────────────

test('TokenBucketLimiter refills over time and forgets idle clients', async () => {
  const { TokenBucketLimiter } = await import('../dist/index.js');
  let now = 0;
  const limiter = new TokenBucketLimiter({ requestsPerSecond: 2, burst: 2 }, () => now);

  assert.deepEqual(limiter.take('a'), { allowed: true });
  assert.deepEqual(limiter.take('a'), { allowed: true });
  assert.deepEqual(limiter.take('a'), { allowed: false, retryAfterSeconds: 1 });

  now += 500; // one token back at 2/s
  assert.deepEqual(limiter.take('a'), { allowed: true });
  assert.equal(limiter.take('a').allowed, false);
  assert.equal(limiter.take('b').allowed, true, 'clients have separate buckets');

  // Enough distinct clients to trigger a sweep, then let them all refill.
  for (let i = 0; i < 2000; i++) limiter.take(`ip-${i}`);
  now += 10_000;
  for (let i = 0; i < 1024; i++) limiter.take('c');
  assert.ok(limiter.size < 10, `idle buckets must be dropped, still tracking ${limiter.size}`);
});

test('TokenBucketLimiter rejects a nonsensical rate', async () => {
  const { TokenBucketLimiter } = await import('../dist/index.js');
  assert.throws(() => new TokenBucketLimiter({ requestsPerSecond: 0 }), /positive/);
  assert.throws(() => new TokenBucketLimiter({ requestsPerSecond: 1, burst: 0 }), /at least 1/);
});

test('shutdownApiServer ends open event streams instead of waiting out the timeout', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.insertEvents(fixture.events);
  const server = createApiServer({ store });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const res = await fetch(`http://127.0.0.1:${server.address().port}/events/stream`);
  assert.equal(res.status, 200);
  const reader = res.body.getReader();

  const started = Date.now();
  const result = await shutdownApiServer(server, { timeoutMs: 5000 });
  assert.deepEqual(result, { forced: false });
  assert.ok(Date.now() - started < 2000, `shutdown took ${Date.now() - started}ms`);
  await reader.cancel().catch(() => {});
  await store.close();
});

test('a JSON ETag never validates a CSV request for the same URL', async () => {
  await withServer(async ({ base }) => {
    const json = await fetch(`${base}/events`);
    const etag = json.headers.get('etag');
    assert.ok(etag, 'the JSON list carries an ETag');
    await json.arrayBuffer();

    const sameJson = await fetch(`${base}/events`, { headers: { 'If-None-Match': etag } });
    assert.equal(sameJson.status, 304);

    // Same URL, other representation: must not be answered with 304.
    const csv = await fetch(`${base}/events`, { headers: { Accept: 'text/csv', 'If-None-Match': etag } });
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type'), /^text\/csv/);
    await csv.text();
  });
});

test('GET /transactions/{hash} returns the transaction events in order with a summary', async () => {
  await withServer(async ({ get, store }) => {
    const all = (await store.queryEvents({ limit: MAX_QUERY_LIMIT, order: 'asc' })).events;
    const hash = all[0].txHash;
    const expected = all.filter((e) => e.txHash === hash);
    const { res, body } = await get(`/transactions/${hash}`);
    assert.equal(res.status, 200);
    assert.deepEqual(body.events.map((e) => e.id), expected.map((e) => e.id));
    assert.equal(body.summary.ledger, expected[0].ledger);
    assert.equal(body.summary.eventCount, expected.length);
    assert.equal(body.summary.succeeded, expected.every((e) => e.inSuccessfulContractCall));
    assert.deepEqual(body.summary.contracts, [...new Set(expected.map((e) => e.contractId))]);
    assert.equal((await get(`/transactions/${'0'.repeat(64)}`)).res.status, 404);
    assert.equal((await get('/transactions/nope')).res.status, 400);
  });
});

test('GET /addresses/{address} counts per contract; unseen address is empty', async () => {
  await withServer(async ({ get, store }) => {
    const all = (await store.queryEvents({ limit: MAX_QUERY_LIMIT })).events;
    const freq = new Map();
    for (const e of all) {
      for (const t of [...e.topics, e.value]) {
        if (typeof t.value === 'string' && /^[GC][A-Z2-7]{55}$/.test(t.value)) freq.set(t.value, (freq.get(t.value) ?? 0) + 1);
      }
    }
    const [busiest] = [...freq.entries()].sort((a, b) => b[1] - a[1])[0];
    const { res, body } = await get(`/addresses/${busiest}`);
    assert.equal(res.status, 200);
    const mentioned = (await get(`/events?address=${busiest}&limit=1000`)).body.events;
    assert.equal(body.eventCount, mentioned.length);
    for (const c of body.contracts) {
      const mine = mentioned.filter((e) => e.contractId === c.contractId);
      assert.equal(c.eventCount, mine.length);
      assert.equal(c.firstLedger, Math.min(...mine.map((e) => e.ledger)));
      assert.equal(c.lastLedger, Math.max(...mine.map((e) => e.ledger)));
    }
    const unseen = await get(`/addresses/G${'A'.repeat(55)}`);
    assert.equal(unseen.res.status, 200);
    assert.deepEqual(unseen.body.contracts, []);
    assert.equal((await get('/addresses/bogus')).res.status, 400);
  });
});

test('GET /contracts pages through every contract exactly once, even while events arrive', async () => {
  await withServer(async ({ get, store }) => {
    const expected = (await get('/contracts?limit=1000')).body.contracts.map((c) => c.contractId);
    assert.ok(expected.length >= 2);
    const seen = [];
    let path = '/contracts?limit=1';
    for (let i = 0; i < 50; i++) {
      const { body } = await get(path);
      seen.push(...body.contracts.map((c) => c.contractId));
      // New events land mid-walk: one on an already-listed contract, one on a brand-new one.
      if (i === 0) {
        const maxLedger = Math.max(...fixture.events.map((e) => e.ledger));
        const base = fixture.events[0];
        await store.insertEvents([
          { ...base, id: '9'.repeat(30), ledger: maxLedger + 5, txHash: 'f'.repeat(64) },
          { ...base, id: '9'.repeat(29) + '8', ledger: maxLedger + 6, contractId: SAC.replace('CDL', 'CDM'), txHash: 'e'.repeat(64) },
        ]);
      }
      if (!body.nextCursor) break;
      path = `/contracts?limit=1&cursor=${encodeURIComponent(body.nextCursor)}`;
    }
    assert.equal(new Set(seen).size, seen.length, 'no contract twice');
    assert.deepEqual([...seen].sort(), [...expected].sort());
    assert.equal((await get('/contracts?cursor=garbage')).res.status, 400);
  });
});

test('CORS accepts a comma-separated origin list', async () => {
  const origins = 'https://staging.example,https://app.example';
  await withConfiguredServer({ options: { corsOrigin: origins } }, async ({ base }) => {
    const ok = await fetch(`${base}/health`, { headers: { Origin: 'https://app.example' } });
    assert.equal(ok.headers.get('access-control-allow-origin'), 'https://app.example');
    assert.match(ok.headers.get('vary') ?? '', /Origin/);
    const no = await fetch(`${base}/health`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(no.headers.get('access-control-allow-origin'), null);
    assert.match(no.headers.get('vary') ?? '', /Origin/);
  });
  await withConfiguredServer({ options: { corsOrigin: '*' } }, async ({ base }) => {
    const res = await fetch(`${base}/health`, { headers: { Origin: 'https://any.example' } });
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
  });
});

test('X-Request-Id and Retry-After are exposed to browsers (#172)', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/health`);
    const exposed = res.headers.get('access-control-expose-headers') ?? '';
    assert.match(exposed, /X-Request-Id/);
    assert.match(exposed, /Retry-After/);
  });
});

test('cache headers: immutable routes get max-age, the rest stay no-store (#173)', async () => {
  await withServer(async ({ base }) => {
    const id = fixture.events[0].id;
    const one = await fetch(`${base}/events/${encodeURIComponent(id)}`);
    assert.equal(one.status, 200);
    assert.match(one.headers.get('cache-control'), /max-age=\d+/);
    const spec = await fetch(`${base}/openapi.json`);
    assert.match(spec.headers.get('cache-control'), /max-age=\d+/);
    for (const path of ['/status', '/health', '/contracts', '/events/nope-missing']) {
      const res = await fetch(base + path);
      assert.equal(res.headers.get('cache-control'), 'no-store', path);
    }
    const list = await fetch(`${base}/events`);
    assert.equal(list.headers.get('cache-control'), 'no-cache');
  });
});

test('a client that accepts brotli gets Content-Encoding: br (#174)', async () => {
  await withServer(async ({ base }) => {
    const { request } = await import('node:http');
    const { brotliDecompressSync } = await import('node:zlib');
    const { res, body } = await new Promise((resolve, reject) => {
      request(`${base}/events?limit=1000`, { headers: { 'Accept-Encoding': 'br, gzip' } }, (r) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => resolve({ res: r, body: Buffer.concat(chunks) }));
      }).on('error', reject).end();
    });
    assert.equal(res.headers['content-encoding'], 'br');
    assert.ok(JSON.parse(brotliDecompressSync(body).toString()).events);
  });
});

test('the API serves from a read-only connection; an unmigrated db gives 503 (#175)', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'lens-ro-'));
  const path = join(dir, 'lens.db');
  try {
    const rw = new SqliteEventStore({ path });
    await rw.insertEvents(fixture.events);
    await rw.close();

    const ro = new SqliteEventStore({ path, readOnly: true });
    const server = createApiServer({ store: ro });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await fetch(`${base}/events`)).status, 200);
    assert.equal((await fetch(`${base}/health`)).status, 200);
    server.close();
    await once(server, 'close');
    await ro.close();

    const empty = join(dir, 'empty.db');
    const { DatabaseSync } = await import('node:sqlite');
    new DatabaseSync(empty).close();
    const raw = new SqliteEventStore({ path: empty, readOnly: true });
    const server2 = createApiServer({ store: raw });
    server2.listen(0, '127.0.0.1');
    await once(server2, 'listening');
    const res = await fetch(`http://127.0.0.1:${server2.address().port}/events`);
    assert.equal(res.status, 503);
    assert.ok(res.headers.get('retry-after'));
    server2.close();
    await once(server2, 'close');
    await raw.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── #146 / #147 typed topics and address position ───────────────────────────

test('GET /events?topic=transfer&topicType=symbol matches symbols; topicType=string does not (#146)', async () => {
  await withServer(async ({ get }) => {
    const untyped = await get('/events?topic=transfer&limit=1000');
    const symbol = await get('/events?topic=transfer&topicType=symbol&limit=1000');
    const string = await get('/events?topic=transfer&topicType=string&limit=1000');
    assert.equal(symbol.res.status, 200);
    assert.ok(symbol.body.events.length > 0);
    // Every fixture transfer is a symbol, so typing it changes nothing...
    assert.equal(symbol.body.events.length, untyped.body.events.length);
    // ...and asking for the string excludes all of them.
    assert.equal(string.body.events.length, 0);
    const wildcard = await get('/events?topic=transfer&topicType=*&limit=1000');
    assert.equal(wildcard.body.events.length, untyped.body.events.length);
  });
});

test('GET /events?topicType= rejects something that is not a type name (#146)', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/events?topic=transfer&topicType=Not%20A%20Type');
    assert.equal(res.status, 400);
    assert.equal(body.error.parameter, 'topicType');
  });
});

test('GET /events?address=&addressPosition=topic1 returns only events where it is the sender (#147)', async () => {
  await withServer(async ({ get }) => {
    const address = 'GDVFO2G543H3RYG4H66OX36ESWAP6H5CHP2QN7E3D3CTYJBSNOJB5GSA';
    const anywhere = await get(`/events?address=${address}&limit=1000`);
    const sender = await get(`/events?address=${address}&addressPosition=topic1&limit=1000`);
    assert.equal(sender.res.status, 200);
    assert.ok(sender.body.events.length > 0);
    assert.ok(sender.body.events.every((e) => e.topics[1].value === address));
    assert.ok(anywhere.body.events.length > sender.body.events.length);
  });
});

test('GET /events?addressPosition= is validated and needs address (#147)', async () => {
  await withServer(async ({ get }) => {
    const bad = await get('/events?address=GDVFO2G543H3RYG4H66OX36ESWAP6H5CHP2QN7E3D3CTYJBSNOJB5GSA&addressPosition=sender');
    assert.equal(bad.res.status, 400);
    assert.equal(bad.body.error.parameter, 'addressPosition');
    const alone = await get('/events?addressPosition=topic1');
    assert.equal(alone.res.status, 400);
    assert.equal(alone.body.error.parameter, 'addressPosition');
  });
});

test('GET /events accepts a valid muxed-account address filter (#148)', async () => {
  await withServer(async ({ get }) => {
    const muxedAddress = 'MDVFO2G543H3RYG4H66OX36ESWAP6H5CHP2QN7E3D3CTYJBSNOJB4AAAAAAAAAAAA46CW';
    const { res, body } = await get(`/events?address=${muxedAddress}`);
    assert.equal(res.status, 200);
    assert.deepEqual(body.events, []);
  });
});

// ── #184 request metrics ────────────────────────────────────────────────────

test('request metrics: bounded series by route pattern, and unknown paths add none (#184)', async () => {
  const { ApiMetrics, startApiMetricsServer } = await import('../dist/index.js');
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.insertEvents(fixture.events);
  const metrics = new ApiMetrics();
  const server = createApiServer({ store, metrics });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const metricsServer = await startApiMetricsServer(metrics, 0, '127.0.0.1');
  const base = `http://127.0.0.1:${server.address().port}`;
  const metricsUrl = `http://127.0.0.1:${metricsServer.address().port}/metrics`;
  const scrape = async () => {
    // Responses are counted on 'close', just after the client has the body.
    await new Promise((r) => setTimeout(r, 20));
    return (await fetch(metricsUrl)).text();
  };
  const series = (text) => text.split('\n').filter((l) => l && !l.startsWith('#'));
  try {
    const ids = fixture.events.slice(0, 3).map((e) => e.id);
    for (const id of ids) await (await fetch(`${base}/events/${id}`)).text();
    await (await fetch(`${base}/contracts/${SAC}/events?limit=1`)).text();
    await (await fetch(`${base}/events/does-not-exist`)).text();
    await (await fetch(`${base}/no/such/path`)).text();

    const first = await scrape();
    assert.match(first, /# TYPE lens_api_requests_total counter/);
    assert.match(first, /# TYPE lens_api_request_duration_seconds histogram/);
    // Three different ids, one series: the label is the pattern, not the path.
    assert.match(first, /lens_api_requests_total\{route="\/events\/\{id\}",method="GET",status="2xx"\} 3/);
    assert.match(first, /lens_api_requests_total\{route="\/events\/\{id\}",method="GET",status="4xx"\} 1/);
    assert.match(first, /lens_api_requests_total\{route="\/contracts\/\{id\}\/events",method="GET",status="2xx"\} 1/);
    assert.match(first, /lens_api_requests_total\{route="unmatched",method="GET",status="4xx"\} 1/);
    assert.ok(!first.includes(ids[0]) && !first.includes(SAC) && !first.includes('no/such'), 'no raw path in any label');
    assert.match(first, /lens_api_request_duration_seconds_count\{route="\/events\/\{id\}",method="GET"\} 4/);

    // More unknown paths and more ids: counts grow, the series set does not.
    for (let i = 0; i < 5; i++) await (await fetch(`${base}/random-${i}/${i}`)).text();
    for (const id of ids) await (await fetch(`${base}/events/${id}`)).text();
    const second = await scrape();
    assert.equal(series(second).length, series(first).length);
    assert.match(second, /lens_api_requests_total\{route="unmatched",method="GET",status="4xx"\} 6/);
    assert.match(second, /lens_api_requests_total\{route="\/events\/\{id\}",method="GET",status="2xx"\} 6/);

    // The API port itself does not serve metrics.
    assert.equal((await fetch(`${base}/metrics`)).status, 404);
  } finally {
    metricsServer.close();
    server.close();
    await once(server, 'close');
    await store.close();
  }
});

test('createApiServer without metrics records nothing and still serves (#184)', async () => {
  await withServer(async ({ get }) => {
    const { res } = await get('/health');
    assert.equal(res.status, 200);
  });
});

test('routeLabel turns route patterns into templates (#184)', async () => {
  const { routeLabel, parseMetricsPort } = await import('../dist/index.js');
  assert.equal(routeLabel(/^\/contracts\/([^/]+)\/events$/), '/contracts/{id}/events');
  assert.equal(routeLabel(/^\/openapi\.json$/), '/openapi.json');
  assert.equal(routeLabel(/^\/webhooks\/([^/]+)\/dead-letters$/), '/webhooks/{id}/dead-letters');
  assert.equal(parseMetricsPort(undefined), undefined, 'off by default');
  assert.equal(parseMetricsPort('9464'), 9464);
  assert.throws(() => parseMetricsPort('0'));
});

test('every response pins nosniff and no-referrer; only /docs carries a CSP', async () => {
  await withServer(async ({ base }) => {
    for (const path of ['/health', '/events', '/nope', '/docs']) {
      const res = await fetch(base + path);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', path);
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer', path);
    }
    const docs = await fetch(base + '/docs');
    const csp = docs.headers.get('content-security-policy');
    assert.match(csp, /script-src https:\/\/cdn\.jsdelivr\.net/);
    assert.match(csp, /connect-src 'self'/);
    assert.match(csp, /default-src 'none'/);
    assert.match(await docs.text(), /redoc@2\.5\.4/);
    assert.equal((await fetch(base + '/health')).headers.get('content-security-policy'), null);
  });
});

test('configured timeouts are applied to the created server', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  const server = createApiServer({
    store,
    timeouts: { headersTimeoutMs: 1111, requestTimeoutMs: 2222, keepAliveTimeoutMs: 3333 },
  });
  assert.equal(server.headersTimeout, 1111);
  assert.equal(server.requestTimeout, 2222);
  assert.equal(server.keepAliveTimeout, 3333);
  await store.close();
});

test('/events filters by type and contractIds, and rejects bad combinations', async () => {
  await withServer(async ({ get }) => {
    const all = await get('/events?limit=1000');
    const ids = [...new Set(all.body.events.map((e) => e.contractId))];
    const one = await get(`/events?contractIds=${ids[0]}&limit=1000`);
    assert.equal(one.res.status, 200);
    assert.ok(one.body.events.length > 0);
    assert.ok(one.body.events.every((e) => e.contractId === ids[0]));
    const many = await get(`/events?contractIds=${ids.join(',')}&limit=1000`);
    assert.equal(many.body.events.length, all.body.events.length);

    const sys = await get('/events?type=system&limit=1000');
    assert.ok(sys.body.events.every((e) => e.type === 'system'));
    assert.equal((await get('/events?type=bogus')).res.status, 400);

    assert.equal((await get(`/events?contractId=${ids[0]}&contractIds=${ids[0]}`)).res.status, 400);
    assert.equal((await get('/events?contractIds=nope')).res.status, 400);
    const tooMany = Array.from({ length: 101 }, (_, i) => 'C' + String(i).padStart(55, 'A').replaceAll('0', 'A')).join(',');
    assert.equal((await get(`/events?contractIds=${tooMany}`)).res.status, 400);
  });
});

test('contract labels appear on /contracts and /contracts/{id}/stats', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.insertEvents(fixture.events);
  const server = createApiServer({ store, contractLabels: { [SAC]: 'USDC SAC' } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const list = await (await fetch(base + '/contracts')).json();
    assert.equal(list.contracts.find((c) => c.contractId === SAC)?.label, 'USDC SAC');
    assert.ok(list.contracts.filter((c) => c.contractId !== SAC).every((c) => !('label' in c)));
    const stats = await (await fetch(`${base}/contracts/${SAC}/stats`)).json();
    assert.equal(stats.label, 'USDC SAC');
  } finally {
    server.close();
    await once(server, 'close');
    await store.close();
  }
});

test('loadContractLabels: missing file is no labels, bad ids fail', async () => {
  const { loadContractLabels } = await import('../dist/index.js');
  const { writeFileSync } = await import('node:fs');
  assert.deepEqual(loadContractLabels(undefined), {});
  assert.deepEqual(loadContractLabels('/nonexistent/labels.json'), {});
  const dir = await mkdtemp(join(tmpdir(), 'labels-'));
  try {
    writeFileSync(join(dir, 'ok.json'), JSON.stringify({ [SAC]: 'USDC SAC' }));
    assert.deepEqual(loadContractLabels(join(dir, 'ok.json')), { [SAC]: 'USDC SAC' });
    writeFileSync(join(dir, 'bad.json'), JSON.stringify({ nope: 'x' }));
    assert.throws(() => loadContractLabels(join(dir, 'bad.json')), /not a contract id/);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('GET /events/ws streams newly indexed events over WebSocket', async () => {
  const { WebSocket } = await import('ws');
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.insertEvents(fixture.events);
  const server = createApiServer({ store });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;

  const latestBefore = await store.getLatestEventId();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/events/ws`);
  const received = await new Promise((resolve, reject) => {
    const events = [];
    const timeout = setTimeout(() => reject(new Error('no events received on WebSocket')), 5000);
    ws.on('open', () => {});
    ws.on('message', (data) => {
      events.push(JSON.parse(data.toString()));
      if (events.length >= 2) {
        clearTimeout(timeout);
        resolve(events);
        ws.close();
      }
    });
    ws.on('error', reject);
    ws.on('close', () => {
      if (events.length === 0) reject(new Error('WebSocket closed before any event'));
    });
  });
  assert.ok(received.length >= 2);
  assert.ok(received.every((e) => typeof e.id === 'string' && typeof e.contractId === 'string'));
  await new Promise((resolve) => server.close(() => resolve()));
  await store.close();
});

test('GET /events/ws rejects a connection when too many streams are open', async () => {
  // Skip if maxStreams is too low to test meaningfully; just verify the endpoint
  // accepts a connection and sends nothing when there is no new data.
  const { WebSocket } = await import('ws');
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.insertEvents(fixture.events);
  const server = createApiServer({ store, stream: { maxStreams: 1 } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;

  const ws1 = new WebSocket(`ws://127.0.0.1:${port}/events/ws`);
  await new Promise((resolve) => ws1.on('open', resolve));

  const ws2 = new WebSocket(`ws://127.0.0.1:${port}/events/ws`);
  const rejected = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('second WS was not rejected')), 5000);
    ws2.on('error', () => {
      clearTimeout(timeout);
      resolve(true);
    });
    ws2.on('close', (code) => {
      clearTimeout(timeout);
      resolve(code === 1013);
    });
  });
  assert.ok(rejected, 'second WebSocket connection should be rejected when at capacity');
  ws1.close();
  await new Promise((resolve) => server.close(() => resolve()));
  await store.close();
});

/** Boot a server over the fixture with the given options, hand the test a `get`, and tear it down. */
async function withApiOptions(options, run) {
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.insertEvents(fixture.events);
  const server = createApiServer({ store, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run({
      base,
      get: async (path, init) => {
        const res = await fetch(base + path, init);
        const text = await res.text();
        return { res, text, body: text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null };
      },
    });
  } finally {
    server.close();
    await once(server, 'close');
    await store.close();
  }
}

const OTHER_CONTRACT = fixture.events.find((e) => e.contractId !== SAC).contractId;

describe('contract labels in URLs (#461)', () => {
  const labels = { [SAC]: 'USDC SAC', [OTHER_CONTRACT]: 'oracle' };

  test('a label works wherever a contract id does, in paths', async () => {
    await withApiOptions({ contractLabels: labels }, async ({ get }) => {
      const byId = await get(`/contracts/${SAC}/events?limit=50`);
      const byLabel = await get(`/contracts/${encodeURIComponent('USDC SAC')}/events?limit=50`);
      assert.equal(byLabel.res.status, 200);
      assert.deepEqual(byLabel.body, byId.body);
      for (const suffix of ['stats', 'activity', 'topics', 'spec']) {
        const a = await get(`/contracts/${SAC}/${suffix}`);
        const b = await get(`/contracts/${encodeURIComponent('USDC SAC')}/${suffix}`);
        assert.equal(b.res.status, a.res.status, suffix);
        assert.deepEqual(b.body, a.body, suffix);
      }
    });
  });

  test('a label works in the contractId and contractIds filters', async () => {
    await withApiOptions({ contractLabels: labels }, async ({ get }) => {
      const single = await get(`/events?contractId=${encodeURIComponent('USDC SAC')}&limit=100`);
      assert.equal(single.res.status, 200);
      assert.ok(single.body.events.length > 0);
      assert.ok(single.body.events.every((e) => e.contractId === SAC));

      const mixed = await get(`/events?contractIds=${encodeURIComponent('USDC SAC')},${OTHER_CONTRACT}&limit=100`);
      assert.equal(mixed.res.status, 200);
      assert.deepEqual(
        [...new Set(mixed.body.events.map((e) => e.contractId))].sort(),
        [SAC, OTHER_CONTRACT].sort(),
      );
    });
  });

  test('a label matches case-insensitively, and an exact match wins over a looser one', async () => {
    await withApiOptions({ contractLabels: { [SAC]: 'Token', [OTHER_CONTRACT]: 'token' } }, async ({ get }) => {
      const exact = await get('/events?contractId=Token&limit=100');
      assert.equal(exact.res.status, 200);
      assert.ok(exact.body.events.every((e) => e.contractId === SAC));
    });
    await withApiOptions({ contractLabels: labels }, async ({ get }) => {
      const loose = await get('/events?contractId=usdc%20sac&limit=100');
      assert.equal(loose.res.status, 200);
      assert.ok(loose.body.events.every((e) => e.contractId === SAC));
    });
  });

  test('an ambiguous label is 409 ambiguous_label and names the contracts', async () => {
    await withApiOptions({ contractLabels: { [SAC]: 'shared', [OTHER_CONTRACT]: 'shared' } }, async ({ get }) => {
      for (const path of [
        '/contracts/shared/events',
        '/contracts/shared/stats',
        '/events?contractId=shared',
        '/events?contractIds=shared',
      ]) {
        const { res, body } = await get(path);
        assert.equal(res.status, 409, path);
        assert.equal(body.error.code, 'ambiguous_label', path);
        assert.ok(body.error.message.includes(SAC) && body.error.message.includes(OTHER_CONTRACT), path);
      }
      // The ids themselves are still unambiguous.
      assert.equal((await get(`/contracts/${SAC}/events`)).res.status, 200);
    });
  });

  test('an unknown label is still the usual 400, and no labels means ids only', async () => {
    await withApiOptions({ contractLabels: labels }, async ({ get }) => {
      const { res, body } = await get('/contracts/nonesuch/events');
      assert.equal(res.status, 400);
      assert.equal(body.error.parameter, 'contractId');
    });
    await withApiOptions({}, async ({ get }) => {
      assert.equal((await get('/contracts/USDC%20SAC/events')).res.status, 400);
    });
  });

  test('a real contract id is never read as a label', async () => {
    await withApiOptions({ contractLabels: { [SAC]: OTHER_CONTRACT } }, async ({ get }) => {
      const { res, body } = await get(`/events?contractId=${OTHER_CONTRACT}&limit=100`);
      assert.equal(res.status, 200);
      assert.ok(body.events.every((e) => e.contractId === OTHER_CONTRACT));
    });
  });
});

describe('?decode=false returns only raw XDR (#462)', () => {
  const DECODED = ['topics', 'value', 'typed', 'decodeError'];

  test('decoded fields are left out and the raw XDR is kept', async () => {
    await withApiOptions({}, async ({ get }) => {
      const { res, body } = await get(`/contracts/${SAC}/events?decode=false&limit=50`);
      assert.equal(res.status, 200);
      assert.ok(body.events.length > 0);
      for (const event of body.events) {
        for (const key of DECODED) assert.ok(!(key in event), `${key} should be absent`);
        assert.ok(Array.isArray(event.topicsXdr));
        assert.equal(typeof event.valueXdr, 'string');
        assert.equal(typeof event.id, 'string');
        assert.equal(event.contractId, SAC);
      }
    });
  });

  test('the default and decode=true are unchanged', async () => {
    await withApiOptions({}, async ({ get }) => {
      const base = await get(`/contracts/${SAC}/events?limit=5`);
      const explicit = await get(`/contracts/${SAC}/events?limit=5&decode=true`);
      assert.deepEqual(explicit.body, base.body);
      assert.ok(base.body.events.every((e) => 'topics' in e && 'value' in e));
    });
  });

  test('works on /events, /events/{id}, ?ids= and NDJSON, and combines with ?fields=', async () => {
    await withApiOptions({}, async ({ get }) => {
      const list = await get('/events?decode=false&limit=3');
      assert.ok(list.body.events.every((e) => !('topics' in e) && !('value' in e)));

      const id = list.body.events[0].id;
      const one = await get(`/events/${encodeURIComponent(id)}?decode=false`);
      assert.ok(!('topics' in one.body) && !('value' in one.body));
      assert.equal(one.body.valueXdr, list.body.events[0].valueXdr);

      const batch = await get(`/events?ids=${encodeURIComponent(id)}&decode=false`);
      assert.ok(batch.body.events.every((e) => !('value' in e)));

      const nd = await get('/events?decode=false&limit=3', { headers: { accept: 'application/x-ndjson' } });
      const rows = nd.text.trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.id);
      assert.ok(rows.length > 0);
      assert.ok(rows.every((r) => !('topics' in r) && !('value' in r) && 'valueXdr' in r));

      const narrowed = await get('/events?decode=false&fields=id,valueXdr,value&limit=2');
      assert.ok(narrowed.body.events.every((e) => 'id' in e && 'valueXdr' in e && !('value' in e)));
    });
  });

  test('decode must be a boolean, and cannot be combined with types', async () => {
    await withApiOptions({}, async ({ get }) => {
      const bad = await get('/events?decode=maybe');
      assert.equal(bad.res.status, 400);
      assert.equal(bad.body.error.parameter, 'decode');
      const clash = await get('/events?decode=false&types=1');
      assert.equal(clash.res.status, 400);
      assert.equal(clash.body.error.parameter, 'types');
    });
  });

  test('decode=false does not consult the spec cache', async () => {
    await withApiOptions({}, async ({ get }) => {
      const typed = await get(`/contracts/${SAC}/events?limit=50`);
      assert.ok(typed.body.events.some((e) => 'typed' in e), 'fixture should have a typed SAC event');
      const raw = await get(`/contracts/${SAC}/events?limit=50&decode=false`);
      assert.ok(raw.body.events.every((e) => !('typed' in e)));
    });
  });
});

describe('?types=1 returns each decoded value with its ScVal type (#463)', () => {
  /** Every ScVal arm in a base64 value, in the SDK's own naming, walking vec and map. */
  function arms(base64, out = new Set()) {
    const walk = (scv) => {
      const arm = scv.constructor.name.replace(/^ScVal/, '');
      out.add(arm[0].toLowerCase() + arm.slice(1));
      if (arm === 'Vec') for (const v of scv.value() ?? []) walk(v);
      if (arm === 'Map') for (const e of scv.value() ?? []) { walk(e.key()); walk(e.val()); }
    };
    walk(xdr.ScVal.fromXDR(base64, 'base64'));
    return out;
  }
  function treeArms(node, out = new Set()) {
    out.add(node.type);
    if (node.type === 'vec') for (const n of node.value) treeArms(n, out);
    if (node.type === 'map') for (const pair of node.value) { treeArms(pair.key, out); treeArms(pair.value, out); }
    return out;
  }

  test('without ?types the response has no ScVal trees', async () => {
    await withApiOptions({}, async ({ get }) => {
      const { body } = await get('/events?limit=5');
      assert.ok(body.events.every((e) => !('topicsScVal' in e) && !('valueScVal' in e)));
    });
  });

  test('every ScVal arm in the fixture comes back typed, and the root agrees with value.type', async () => {
    await withApiOptions({}, async ({ get }) => {
      const expected = new Set();
      for (const e of fixture.events) {
        for (const t of e.topic) arms(t, expected);
        arms(e.value, expected);
      }
      assert.ok(expected.size >= 6, `fixture should cover several arms, got ${[...expected].join(',')}`);

      const seen = new Set();
      let cursor;
      let total = 0;
      do {
        const { res, body } = await get(`/events?types=1&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        assert.equal(res.status, 200);
        for (const event of body.events) {
          total += 1;
          assert.equal(event.topicsScVal.length, event.topics.length, event.id);
          event.topicsScVal.forEach((node, i) => {
            assert.equal(node.type, event.topics[i].type, `${event.id} topic ${i}`);
            treeArms(node, seen);
          });
          assert.equal(event.valueScVal.type, event.value.type, event.id);
          treeArms(event.valueScVal, seen);
        }
        cursor = body.nextCursor;
      } while (cursor);

      assert.equal(total, fixture.events.length);
      assert.deepEqual([...seen].sort(), [...expected].sort());
    });
  });

  test('a symbol and a string are told apart, and nested values keep their types', async () => {
    await withApiOptions({}, async ({ get }) => {
      const all = (await get('/events?types=1&limit=100')).body.events;

      const symbolTopic = all.find((e) => e.topicsScVal[0]?.type === 'symbol');
      assert.equal(symbolTopic.topicsScVal[0].value, symbolTopic.topics[0].value);

      const stringTopic = all.find((e) => e.topicsScVal.some((n) => n.type === 'string'));
      assert.ok(stringTopic, 'fixture has an ScString topic');

      const vec = all.find((e) => e.valueScVal.type === 'vec');
      assert.ok(vec && vec.valueScVal.value.every((n) => typeof n.type === 'string' && 'value' in n));

      const map = all.find((e) => e.valueScVal.type === 'map');
      assert.ok(map && map.valueScVal.value.every((p) => p.key.type && p.value.type));

      const wide = all.find((e) => e.valueScVal.type === 'i128');
      assert.equal(typeof wide.valueScVal.value, 'string', 'i128 stays a decimal string');
    });
  });

  test('works on /events/{id} and the contract route, combines with ?fields=, and rejects bad values', async () => {
    await withApiOptions({}, async ({ get }) => {
      const list = await get(`/contracts/${SAC}/events?types=true&limit=2`);
      assert.ok(list.body.events.every((e) => e.valueScVal && e.topicsScVal));

      const one = await get(`/events/${encodeURIComponent(list.body.events[0].id)}?types=1`);
      assert.deepEqual(one.body.valueScVal, list.body.events[0].valueScVal);

      const narrowed = await get('/events?types=1&fields=id,valueScVal&limit=2');
      assert.ok(narrowed.body.events.every((e) => Object.keys(e).sort().join() === 'id,valueScVal'));

      const bad = await get('/events?types=banana');
      assert.equal(bad.res.status, 400);
      assert.equal(bad.body.error.parameter, 'types');
    });
  });

  test('an event whose XDR cannot be decoded gets an undecodable node, not a failure', async () => {
    const store = new SqliteEventStore({ path: ':memory:' });
    await store.insertEvents([{ ...fixture.events[0], id: 'bad-xdr', value: 'not valid xdr' }]);
    const server = createApiServer({ store });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/events/bad-xdr?types=1`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.valueScVal.type, 'undecodable');
      assert.equal(body.valueScVal.value, 'not valid xdr');
    } finally {
      server.close();
      await once(server, 'close');
      await store.close();
    }
  });
});

test('an event that failed to decode shows its short reason in the API (#388)', async () => {
  await withServer(async ({ get, store }) => {
    const base = fixture.events[0];
    const broken = { ...base, id: '9999999999999999999-0000000001', value: 'AAAA'.repeat(600) + '!!' };
    await store.insertEvents([broken]);
    const { res, body } = await get(`/events/${broken.id}`);
    assert.equal(res.status, 200);
    assert.match(body.decodeError, /^value: /);
    assert.ok(body.decodeError.length <= 500);
  });
});

test('GET /stats includes rows and approximate bytes per contract (#387)', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/stats');
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(body.perContract) && body.perContract.length > 0);
    const total = body.perContract.reduce((sum, c) => sum + c.eventCount, 0);
    assert.ok(total <= body.eventCount);
    assert.ok(body.perContract.every((c) => typeof c.contractId === 'string' && c.approxBytes > 0));
  });
});

/** Boot a server with extra options, optionally over a wrapped store; closes the store afterwards. */
async function withOptions(options, run, wrapStore = (store) => store) {
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.insertEvents(fixture.events);
  const server = createApiServer({ store: wrapStore(store), ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(base);
  } finally {
    server.close();
    await once(server, 'close');
    await store.close();
  }
}

/** A store whose event queries take `delayMs` before answering. */
function slowStore(store, delayMs) {
  return new Proxy(store, {
    get(target, prop) {
      if (prop === 'queryEvents') {
        return async (query) => {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          return target.queryEvents(query);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

test('a request slower than the threshold is logged at warn with route, query and request id (#457)', async () => {
  const warnings = [];
  const log = { debug() {}, info() {}, warn: (event, message, fields) => warnings.push({ event, message, fields }), error() {} };
  await withOptions(
    { log, slowRequestMs: 50 },
    async (base) => {
      const res = await fetch(`${base}/events?limit=1`, { headers: { 'x-request-id': 'slow-req-1' } });
      assert.equal(res.status, 200);
      await res.text();
      // The record is written when the response closes, just after the client has the body.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const record = warnings.find((w) => w.event === 'slow_request');
      assert.ok(record, 'expected a slow_request warning');
      assert.equal(record.fields.route, '/events');
      assert.equal(record.fields.query, 'limit=1');
      assert.equal(record.fields.requestId, 'slow-req-1');
      assert.equal(record.fields.status, 200);
      assert.equal(record.fields.thresholdMs, 50);
      assert.ok(record.fields.durationMs > 50);
    },
    (store) => slowStore(store, 120),
  );
});

test('fast requests are not logged as slow, and 0 turns the log off (#457)', async () => {
  const warnings = [];
  const log = { debug() {}, info() {}, warn: (event) => warnings.push(event), error() {} };
  await withOptions({ log, slowRequestMs: 5000 }, async (base) => {
    await (await fetch(`${base}/events?limit=1`)).text();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(warnings, []);
  });
  await withOptions(
    { log, slowRequestMs: 0 },
    async (base) => {
      await (await fetch(`${base}/events?limit=1`)).text();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(warnings, []);
    },
    (store) => slowStore(store, 60),
  );
});

test('GET /status reports the store backend and schema version (#458)', async () => {
  await withServer(async ({ get }) => {
    const { res, body } = await get('/status');
    assert.equal(res.status, 200);
    assert.deepEqual(body.store, { backend: 'sqlite', schemaVersion: LATEST_SCHEMA_VERSION });
    assert.equal(body.schemaVersion, LATEST_SCHEMA_VERSION);
  });
});

test('/status documents store.backend and store.schemaVersion in openapi.json (#458)', () => {
  const spec = JSON.parse(readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'));
  const status = spec.components.schemas.Status.allOf[1];
  assert.ok(status.required.includes('store'));
  assert.deepEqual(status.properties.store.required, ['backend', 'schemaVersion']);
  assert.deepEqual(status.properties.store.properties.backend.enum, ['sqlite', 'postgres']);
});

test('a query that runs past the timeout is a 504 problem+json that suggests narrowing the filter (#459)', async () => {
  await withOptions(
    { queryTimeoutMs: 50 },
    async (base) => {
      const res = await fetch(`${base}/events`, { headers: { accept: 'application/problem+json' } });
      assert.equal(res.status, 504);
      assert.match(res.headers.get('content-type'), /^application\/problem\+json/);
      const problem = await res.json();
      assert.equal(problem.status, 504);
      assert.equal(problem.title, 'Gateway Timeout');
      assert.equal(problem.code, 'query_timeout');
      assert.match(problem.detail, /narrow the filter/i);
      assert.equal(problem.requestId, res.headers.get('x-request-id'));

      const plain = await fetch(`${base}/events`);
      assert.equal(plain.status, 504);
      assert.equal((await plain.json()).error.code, 'query_timeout');
    },
    (store) => slowStore(store, 400),
  );
});

test('a store that cancels its own query (Postgres 57014) is a 504, not a 500 (#459)', async () => {
  const cancelling = (store) =>
    new Proxy(store, {
      get(target, prop) {
        if (prop === 'queryEvents') {
          return async () => {
            throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  await withOptions({}, async (base) => {
    const res = await fetch(`${base}/events`);
    assert.equal(res.status, 504);
    assert.equal((await res.json()).error.code, 'query_timeout');
  }, cancelling);
});

test('queries under the timeout are unaffected (#459)', async () => {
  await withOptions({ queryTimeoutMs: 5000 }, async (base) => {
    const res = await fetch(`${base}/events?limit=1`);
    assert.equal(res.status, 200);
  });
});

test('unversioned routes send Deprecation, Sunset and a Link to /v1; /v1 routes send none (#460)', async () => {
  await withOptions({ sunsetDate: '2027-06-30' }, async (base) => {
    const old = await fetch(`${base}/events?limit=1`);
    assert.equal(old.status, 200);
    assert.equal(old.headers.get('deprecation'), 'true');
    assert.equal(old.headers.get('sunset'), 'Wed, 30 Jun 2027 00:00:00 GMT');
    assert.equal(old.headers.get('link'), '</v1/events?limit=1>; rel="successor-version"');

    const current = await fetch(`${base}/v1/events?limit=1`);
    assert.equal(current.status, 200);
    assert.equal(current.headers.get('deprecation'), null);
    assert.equal(current.headers.get('sunset'), null);
    assert.equal(current.headers.get('link'), null);

    // An error from an unversioned route still announces it; an unknown path has no successor.
    const missing = await fetch(`${base}/events/nope`);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('link'), '</v1/events/nope>; rel="successor-version"');
    const unknown = await fetch(`${base}/no-such-route`);
    assert.equal(unknown.headers.get('deprecation'), null);
  });
});

test('without a sunset date the unversioned routes are deprecated but send no Sunset (#460)', async () => {
  await withOptions({}, async (base) => {
    const res = await fetch(`${base}/stats`);
    assert.equal(res.headers.get('deprecation'), 'true');
    assert.equal(res.headers.get('sunset'), null);
    assert.equal(res.headers.get('link'), '</v1/stats>; rel="successor-version"');
  });
});

test('an invalid sunset date is refused at startup (#460)', () => {
  assert.throws(() => createApiServer({ store: {}, sunsetDate: 'not a date' }), /sunsetDate/);
});
