import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { SqliteEventStore } from '@soroban-lens/store';
import { createApiServer } from '../dist/index.js';

const fixture = JSON.parse(readFileSync(new URL('../../../fixtures/testnet-events.json', import.meta.url), 'utf8'));
const fixtureSpecs = JSON.parse(readFileSync(new URL('../../../fixtures/testnet-specs.json', import.meta.url), 'utf8')).specs;
const SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

/** A store wrapper that counts reads, to prove rejected queries never reach it. */
function spyOn(store) {
  const calls = { count: 0 };
  const proxy = new Proxy(store, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      if (['queryEvents', 'listContracts', 'listTopics', 'getEvent'].includes(prop)) {
        return (...args) => {
          calls.count += 1;
          return value.apply(target, args);
        };
      }
      return value.bind(target);
    },
  });
  return { proxy, calls };
}

async function withGraphQL(run, graphql = { enabled: true }, { typedFieldIndex = false } = {}) {
  const real = new SqliteEventStore({ path: ':memory:', typedFieldIndex });
  await real.insertEvents(fixture.events);
  const { proxy, calls } = spyOn(real);
  const server = createApiServer({ store: proxy, graphql });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (query, variables, extra = {}) => {
    const res = await fetch(`${base}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables, ...extra }),
    });
    return { res, body: await res.json() };
  };
  try {
    await run({ base, post, calls, store: real });
  } finally {
    server.close();
    await once(server, 'close');
    await real.close();
  }
}

test('the schema covers events, contracts and topics, and matches REST', async () => {
  await withGraphQL(async ({ base, post }) => {
    const rest = await (await fetch(`${base}/contracts/${SAC}/events?limit=3`)).json();
    const { res, body } = await post(
      `query($id: String!) { events(contractId: $id, limit: 3) { total nextCursor events { id ledger txHash } } }`,
      { id: SAC },
    );
    assert.equal(res.status, 200);
    assert.equal(body.errors, undefined);
    assert.deepEqual(body.data.events.events.map((e) => e.id), rest.events.map((e) => e.id));
    assert.equal(body.data.events.total, rest.total);
    assert.equal(body.data.events.nextCursor, rest.nextCursor);

    const topics = await post(`{ topics(contractId: "${SAC}", limit: 5) { topic count } }`);
    const restTopics = await (await fetch(`${base}/contracts/${SAC}/topics?limit=5`)).json();
    assert.deepEqual(topics.body.data.topics, restTopics.topics);

    const contracts = await post(`{ contracts(limit: 100) { contractId eventCount } }`);
    const restContracts = await (await fetch(`${base}/contracts?limit=100`)).json();
    assert.deepEqual(contracts.body.data.contracts.map((c) => c.contractId), restContracts.contracts.map((c) => c.contractId));
  });
});

test('events can be joined to their contract summary', async () => {
  await withGraphQL(async ({ post }) => {
    const { body } = await post(`{ events(limit: 2) { events { id contract { contractId eventCount } } } }`);
    for (const event of body.data.events.events) {
      assert.ok(event.contract.contractId);
      assert.ok(event.contract.eventCount >= 1);
    }
    const nested = await post(
      `{ contract(id: "${SAC}") { contractId events(limit: 2) { events { id contractId } } topics(limit: 3) { topic } } }`,
    );
    assert.equal(nested.body.data.contract.contractId, SAC);
    assert.ok(nested.body.data.contract.events.events.every((e) => e.contractId === SAC));
    assert.ok(nested.body.data.contract.topics.length <= 3);
  });
});

test('typed field filters are available through GraphQL event queries', async () => {
  await withGraphQL(async ({ post, store }) => {
    const spec = fixtureSpecs.find((record) => record.contractId === SAC);
    await store.saveContractSpec(spec);
    const expected = await store.queryEvents({
      contractId: SAC,
      typedField: 'amount',
      typedGte: '1000000',
      limit: 2,
    });
    const { body } = await post(
      `query($field: String!, $minimum: String!) {
        events(contractId: "${SAC}", typedField: $field, typedGte: $minimum, limit: 2) {
          events { id }
        }
      }`,
      { field: 'amount', minimum: '1000000' },
    );
    assert.equal(body.errors, undefined);
    assert.deepEqual(body.data.events.events.map((event) => event.id), expected.events.map((event) => event.id));
  }, { enabled: true }, { typedFieldIndex: true });
});

test('aliases, fragments, variables, @skip/@include and __typename work', async () => {
  await withGraphQL(async ({ post }) => {
    const { body } = await post(
      `query Q($skip: Boolean = false) {
         first: events(limit: 1) { ...Page }
         second: events(limit: 2, order: asc) { ...Page }
       }
       fragment Page on EventPage {
         __typename
         total @skip(if: $skip)
         events { id ... on Event { ledger } }
       }`,
      { skip: true },
    );
    assert.equal(body.errors, undefined);
    assert.equal(body.data.first.__typename, 'EventPage');
    assert.equal(body.data.first.events.length, 1);
    assert.equal(body.data.second.events.length, 2);
    assert.ok(!('total' in body.data.first));
  });
});

test('GET /graphql accepts the query in the URL', async () => {
  await withGraphQL(async ({ base }) => {
    const url = `${base}/graphql?query=${encodeURIComponent('{ events(limit: 1) { total } }')}`;
    const res = await fetch(url);
    assert.equal(res.status, 200);
    assert.equal(typeof (await res.json()).data.events.total, 'number');
  });
});

// ── limits ───────────────────────────────────────────────────────────────────

test('a too-deep query is rejected before the store is read', async () => {
  await withGraphQL(async ({ post, calls }) => {
    const deep = '{ contracts(limit: 1) { events(limit: 1) { events { contract { events(limit: 1) { events { contract { events(limit: 1) { events { id } } } } } } } } } }';
    const { res, body } = await post(deep);
    assert.equal(res.status, 400);
    assert.equal(body.errors[0].extensions.code, 'QUERY_TOO_DEEP');
    assert.equal(calls.count, 0);
  });
});

test('query-complexity limit: nested pagination is rejected, a plain page is not', async () => {
  await withGraphQL(async ({ post, calls }) => {
    const heavy = await post('{ contracts(limit: 100) { events(limit: 100) { events { id } } } }');
    assert.equal(heavy.res.status, 400);
    assert.equal(heavy.body.errors[0].extensions.code, 'QUERY_TOO_COMPLEX');
    assert.equal(calls.count, 0, 'a rejected query must not touch the store');

    const plain = await post('{ events(limit: 50) { total events { id topics { type value } contract { contractId } } } }');
    assert.equal(plain.res.status, 200);
    assert.equal(plain.body.errors, undefined);
  });
});

test('the limits are configurable and actually hold', async () => {
  await withGraphQL(
    async ({ post }) => {
      const ok = await post('{ events(limit: 1) { events { id } } }');
      assert.equal(ok.res.status, 200);

      const tooDeep = await post('{ events(limit: 1) { events { contract { contractId } } } }');
      assert.equal(tooDeep.body.errors[0].extensions.code, 'QUERY_TOO_DEEP');

      const tooCostly = await post('{ events(limit: 1000) { events { id ledger } } }');
      assert.equal(tooCostly.body.errors[0].extensions.code, 'QUERY_TOO_COMPLEX');
    },
    { enabled: true, maxDepth: 3, maxComplexity: 100 },
  );
});

test('oversized documents are rejected', async () => {
  await withGraphQL(
    async ({ post }) => {
      const { res, body } = await post(`{ events { total } } # ${'x'.repeat(200)}`);
      assert.equal(res.status, 400);
      assert.equal(body.errors[0].extensions.code, 'QUERY_TOO_LARGE');
    },
    { enabled: true, maxQueryLength: 100 },
  );
});

// ── rejections ───────────────────────────────────────────────────────────────

test('mutations, unknown fields, unknown arguments and introspection are validation errors', async () => {
  await withGraphQL(async ({ post }) => {
    for (const query of [
      'mutation { events { total } }',
      '{ nope }',
      '{ events { nope } }',
      '{ events(bogus: 1) { total } }',
      '{ __schema { types { name } } }',
      '{ events { total { x } } }',
      '{ events }',
      '{ ...Missing }',
    ]) {
      const { res, body } = await post(query);
      assert.equal(res.status, 400, query);
      assert.equal(body.errors[0].extensions.code, 'GRAPHQL_VALIDATION_FAILED', query);
    }
  });
});

test('syntax errors are 400 parse failures', async () => {
  await withGraphQL(async ({ post }) => {
    for (const query of ['{ events ', '{ events(limit: ) { total } }', '', '{ events { total } } }']) {
      const { res, body } = await post(query);
      assert.equal(res.status, 400, query);
      assert.equal(body.errors[0].extensions.code, 'GRAPHQL_PARSE_FAILED', query);
    }
  });
});

test('bad argument values are BAD_USER_INPUT, and REST validation applies', async () => {
  await withGraphQL(async ({ post }) => {
    const wrongType = await post('{ events(limit: "ten") { total } }');
    assert.equal(wrongType.res.status, 400);
    assert.equal(wrongType.body.errors[0].extensions.code, 'BAD_USER_INPUT');

    const badId = await post('{ events(contractId: "nope") { total } }');
    assert.equal(badId.body.data, null);
    assert.equal(badId.body.errors[0].extensions.code, 'BAD_USER_INPUT');
    assert.match(badId.body.errors[0].message, /not a contract id/);

    const overLimit = await post('{ events(limit: 5000) { total } }');
    assert.equal(overLimit.body.data, null);
    assert.equal(overLimit.body.errors[0].extensions.code, 'BAD_USER_INPUT');
    assert.match(overLimit.body.errors[0].message, /"limit" must be between 1 and/);
  });
});

test('a missing required variable is rejected', async () => {
  await withGraphQL(async ({ post }) => {
    const { res, body } = await post('query($id: String!) { event(id: $id) { id } }', {});
    assert.equal(res.status, 400);
    assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT');
  });
});

test('the REST routes are untouched when GraphQL is enabled', async () => {
  await withGraphQL(async ({ base }) => {
    const res = await fetch(`${base}/events?limit=1`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.events.length, 1);
    assert.ok(!('data' in body));
  });
});

// ── #442: limit errors say what was measured and which setting to change ────

test('limit errors carry the limit, the measured value and the setting name', async () => {
  await withGraphQL(
    async ({ post, calls }) => {
      const deep = await post('{ events(limit: 1) { events { contract { contractId } } } }');
      assert.equal(deep.res.status, 400);
      const d = deep.body.errors[0];
      assert.equal(d.extensions.code, 'QUERY_TOO_DEEP');
      assert.equal(d.extensions.maxDepth, 3);
      assert.equal(d.extensions.depth, 4);
      assert.equal(d.extensions.setting, 'LENS_GRAPHQL_MAX_DEPTH');
      assert.match(d.message, /depth is at least 4, above the maximum of 3 \(LENS_GRAPHQL_MAX_DEPTH\)/);

      const costly = await post('{ events(limit: 1000) { events { id ledger } } }');
      const c = costly.body.errors[0];
      assert.equal(c.extensions.code, 'QUERY_TOO_COMPLEX');
      assert.equal(c.extensions.maxComplexity, 100);
      assert.ok(c.extensions.cost > 100);
      assert.equal(c.extensions.setting, 'LENS_GRAPHQL_MAX_COMPLEXITY');
      assert.match(c.message, /cost is at least \d+, above the maximum of 100/);

      const long = await post(`{ events { total } } # ${'x'.repeat(300)}`);
      const l = long.body.errors[0];
      assert.equal(l.extensions.code, 'QUERY_TOO_LARGE');
      assert.equal(l.extensions.maxQueryLength, 200);
      assert.ok(l.extensions.length > 200);

      assert.equal(calls.count, 0, 'none of them reached the store');
    },
    { enabled: true, maxDepth: 3, maxComplexity: 100, maxQueryLength: 200 },
  );
});

test('depth is counted at exactly the limit: N levels pass, N+1 do not', async () => {
  await withGraphQL(
    async ({ post }) => {
      // events(1) > events(2) > contract(3) > contractId(4)
      const atLimit = await post('{ events(limit: 1) { events { contract { contractId } } } }');
      assert.equal(atLimit.res.status, 200);
      const over = await post('{ events(limit: 1) { events { contract { topics(limit: 1) { topic } } } } }');
      assert.equal(over.body.errors[0].extensions.code, 'QUERY_TOO_DEEP');
    },
    { enabled: true, maxDepth: 4 },
  );
});

test('the Relay first/last arguments are costed like limit', async () => {
  await withGraphQL(
    async ({ post }) => {
      assert.equal((await post('{ events(first: 10) { edges { node { id } } } }')).res.status, 200);
      const heavy = await post('{ events(first: 1000) { edges { node { id ledger } } } }');
      assert.equal(heavy.body.errors[0].extensions.code, 'QUERY_TOO_COMPLEX');
      const nested = await post('{ contractsConnection(first: 100) { edges { node { events(last: 100) { nodes { id } } } } } }');
      assert.equal(nested.body.errors[0].extensions.code, 'QUERY_TOO_COMPLEX');
    },
    { enabled: true, maxComplexity: 2000 },
  );
});

// ── #444: Relay connections ──────────────────────────────────────────────────

const RELAY_PAGE = `query($first: Int, $after: String, $last: Int, $before: String) {
  events(contractId: "${SAC}", first: $first, after: $after, last: $last, before: $before) {
    totalCount
    edges { cursor node { id } }
    pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
  }
}`;

test('events is a Relay connection: walking with first/after visits every event once', async () => {
  await withGraphQL(async ({ base, post }) => {
    const rest = await (await fetch(`${base}/contracts/${SAC}/events?limit=1000`)).json();
    const seen = [];
    let after = null;
    let pages = 0;
    for (;;) {
      const { res, body } = await post(RELAY_PAGE, { first: 4, after });
      assert.equal(res.status, 200, JSON.stringify(body));
      const conn = body.data.events;
      assert.equal(conn.totalCount, rest.total);
      for (const edge of conn.edges) assert.equal(edge.cursor, edge.node.id, 'an edge cursor is its event id');
      seen.push(...conn.edges.map((e) => e.node.id));
      assert.equal(conn.pageInfo.startCursor, conn.edges[0]?.cursor ?? null);
      assert.equal(conn.pageInfo.endCursor, conn.edges.at(-1)?.cursor ?? null);
      assert.equal(conn.pageInfo.hasPreviousPage, pages > 0);
      pages += 1;
      if (!conn.pageInfo.hasNextPage) break;
      after = conn.pageInfo.endCursor;
    }
    assert.ok(pages > 1, 'the fixture spans several pages of 4');
    assert.deepEqual(seen, rest.events.map((e) => e.id));
  });
});

test('last/before pages backward and returns the page before the cursor', async () => {
  await withGraphQL(async ({ post }) => {
    const p1 = (await post(RELAY_PAGE, { first: 3 })).body.data.events;
    const p2 = (await post(RELAY_PAGE, { first: 3, after: p1.pageInfo.endCursor })).body.data.events;
    const back = (await post(RELAY_PAGE, { last: 3, before: p2.pageInfo.startCursor })).body.data.events;
    assert.deepEqual(back.edges.map((e) => e.node.id), p1.edges.map((e) => e.node.id));
    assert.equal(back.pageInfo.hasPreviousPage, false);
    assert.equal(back.pageInfo.hasNextPage, true);
  });
});

test('the old page fields still work next to the connection fields', async () => {
  await withGraphQL(async ({ post }) => {
    const { body } = await post(`{ events(contractId: "${SAC}", limit: 2) { total nextCursor events { id } edges { node { id } } nodes { id } } }`);
    const page = body.data.events;
    assert.deepEqual(page.edges.map((e) => e.node.id), page.events.map((e) => e.id));
    assert.deepEqual(page.nodes.map((e) => e.id), page.events.map((e) => e.id));
    assert.equal(page.nextCursor, page.events.at(-1).id);
  });
});

test('conflicting Relay arguments are BAD_USER_INPUT', async () => {
  await withGraphQL(async ({ post }) => {
    for (const args of ['first: 1, last: 1', 'after: "a", before: "b"', 'first: 1, limit: 1', 'after: "a", cursor: "b"', 'first: 1, before: "x"', 'last: 1, after: "x"']) {
      const { body } = await post(`{ events(${args}) { totalCount } }`);
      assert.equal(body.data, null, args);
      assert.equal(body.errors[0].extensions.code, 'BAD_USER_INPUT', args);
    }
  });
});

test('contractsConnection pages contracts with per-edge cursors', async () => {
  await withGraphQL(async ({ base, post }) => {
    const rest = await (await fetch(`${base}/contracts?limit=1000`)).json();
    assert.ok(rest.contracts.length >= 2, 'fixture has several contracts');
    const q = `query($after: String) { contractsConnection(first: 1, after: $after) {
      edges { cursor node { contractId } } pageInfo { hasNextPage hasPreviousPage endCursor } } }`;
    const seen = [];
    let after = null;
    for (;;) {
      const { res, body } = await post(q, { after });
      assert.equal(res.status, 200, JSON.stringify(body));
      const conn = body.data.contractsConnection;
      assert.equal(conn.pageInfo.hasPreviousPage, after !== null);
      seen.push(...conn.edges.map((e) => e.node.contractId));
      if (!conn.pageInfo.hasNextPage) break;
      after = conn.pageInfo.endCursor;
    }
    assert.deepEqual(seen, rest.contracts.map((c) => c.contractId));

    // Any edge cursor resumes right after that edge.
    const all = (await post(`{ contractsConnection(first: 100) { edges { cursor node { contractId } } } }`)).body.data
      .contractsConnection.edges;
    const fromFirst = (await post(q.replace('first: 1', 'first: 100'), { after: all[0].cursor })).body.data.contractsConnection;
    assert.deepEqual(fromFirst.edges.map((e) => e.node.contractId), all.slice(1).map((e) => e.node.contractId));

    const bad = await post(q, { after: 'not-a-cursor' });
    assert.equal(bad.body.errors[0].extensions.code, 'BAD_USER_INPUT');
  });
});

// ── #443: subscriptions over Server-Sent Events ──────────────────────────────

/**
 * A minimal client for the GraphQL-over-SSE "distinct connections" protocol,
 * as `graphql-sse` speaks it: POST the operation with
 * `Accept: text/event-stream`, then read `next` / `complete` messages.
 */
async function subscribe(base, query, variables, headers = {}) {
  const controller = new AbortController();
  const res = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...headers },
    body: JSON.stringify({ query, variables }),
    signal: controller.signal,
  });
  let reader;
  const decoder = new TextDecoder();
  let buffer = '';
  const messages = [];
  const take = async (n, timeoutMs = 4000) => {
    reader ??= res.body.getReader();
    const deadline = Date.now() + timeoutMs;
    while (messages.length < n) {
      if (Date.now() > deadline) throw new Error(`timed out after ${messages.length} of ${n} messages`);
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let i;
      while ((i = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        const msg = { event: 'message', data: '', id: undefined };
        let hasField = false;
        for (const line of block.split('\n')) {
          if (line.startsWith(':') || line === '') continue;
          const [field, ...rest] = line.split(':');
          const value = rest.join(':').replace(/^ /, '');
          if (field === 'event') { msg.event = value; hasField = true; }
          else if (field === 'data') { msg.data += value; hasField = true; }
          else if (field === 'id') msg.id = value;
        }
        if (hasField) messages.push({ ...msg, payload: msg.data ? JSON.parse(msg.data) : undefined });
      }
    }
    return messages.splice(0, n);
  };
  return { res, take, close: () => controller.abort() };
}

async function withLiveGraphQL(run, seedCount) {
  const ordered = [...fixture.events].sort((a, b) => (a.id < b.id ? -1 : 1));
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.insertEvents(ordered.slice(0, seedCount));
  const server = createApiServer({ store, graphql: { enabled: true }, stream: { pollIntervalMs: 20 } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run({ base, store, incoming: ordered.slice(seedCount) });
  } finally {
    server.close();
    server.closeAllConnections?.();
    await store.close();
  }
}

test('a subscription receives each newly indexed event as a GraphQL `next` message', async () => {
  await withLiveGraphQL(async ({ base, store, incoming }) => {
    const sub = await subscribe(base, 'subscription { events { id ledger contractId } }');
    assert.equal(sub.res.status, 200);
    assert.match(sub.res.headers.get('content-type'), /^text\/event-stream/);
    const fresh = incoming.slice(0, 3);
    await store.insertEvents(fresh);
    const messages = await sub.take(3);
    sub.close();
    assert.deepEqual(messages.map((m) => m.event), ['next', 'next', 'next']);
    assert.deepEqual(messages.map((m) => m.id), fresh.map((e) => e.id));
    assert.deepEqual(
      messages.map((m) => m.payload),
      fresh.map((e) => ({ data: { events: { id: e.id, ledger: e.ledger, contractId: e.contractId } } })),
    );
  }, fixture.events.length - 5);
});

test('subscription filters, variables and aliases apply', async () => {
  await withLiveGraphQL(async ({ base, store, incoming }) => {
    const target = incoming.find((e) => e.contractId === SAC) ?? incoming[0];
    const sub = await subscribe(base, 'subscription($c: String!) { live: events(contractId: $c) { id } }', {
      c: target.contractId,
    });
    await store.insertEvents(incoming);
    const [first] = await sub.take(1);
    sub.close();
    assert.equal(first.payload.data.live.id, incoming.find((e) => e.contractId === target.contractId).id);
  }, fixture.events.length - 10);
});

test('subscriptions are validated and limited before a stream opens', async () => {
  await withLiveGraphQL(async ({ base }) => {
    const two = await subscribe(base, 'subscription { a: events { id } b: events { id } }');
    assert.equal(two.res.status, 400);
    assert.match((await two.res.json()).errors[0].message, /exactly one root field/);

    const unknown = await subscribe(base, 'subscription { nope { id } }');
    assert.equal(unknown.res.status, 400);

    const paged = await subscribe(base, 'subscription { events(limit: 5) { id } }');
    assert.equal(paged.res.status, 400, 'pagination arguments make no sense on a live stream');

    const badId = await subscribe(base, 'subscription { events(contractId: "nope") { id } }');
    assert.equal(badId.res.status, 400);
    assert.equal((await badId.res.json()).errors[0].extensions.code, 'BAD_USER_INPUT');

    const deep = await subscribe(
      base,
      'subscription { events { contract { events(limit: 1) { events { contract { events(limit: 1) { events { contract { contractId } } } } } } } } }',
    );
    assert.equal(deep.res.status, 400);
    assert.equal((await deep.res.json()).errors[0].extensions.code, 'QUERY_TOO_DEEP');
  }, 10);
});

test('without Accept: text/event-stream a subscription is a clear 400', async () => {
  await withGraphQL(async ({ post }) => {
    const { res, body } = await post('subscription { events { id } }');
    assert.equal(res.status, 400);
    assert.match(body.errors[0].message, /Accept: text\/event-stream/);
  });
});

test('a query sent over SSE answers with one `next` and a `complete`', async () => {
  await withLiveGraphQL(async ({ base }) => {
    const sub = await subscribe(base, '{ events(limit: 2) { totalCount } }');
    const [next, complete] = await sub.take(2);
    assert.equal(next.event, 'next');
    assert.equal(next.payload.data.events.totalCount, 10);
    assert.equal(complete.event, 'complete');
  }, 10);
});

test('shutting the server down completes open subscriptions', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  const server = createApiServer({ store, graphql: { enabled: true }, stream: { pollIntervalMs: 20 } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const sub = await subscribe(`http://127.0.0.1:${server.address().port}`, 'subscription { events { id } }');
  server.close();
  const [complete] = await sub.take(1);
  assert.equal(complete.event, 'complete');
  await store.close();
});
