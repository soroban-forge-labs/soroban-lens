#!/usr/bin/env node
/**
 * Fill in the success-response examples in openapi.json (#445) from the
 * committed testnet fixture, by running the real server over it.
 *
 *   npm run build -w @soroban-lens/api && node packages/api/scripts/openapi-examples.mjs
 *
 * The examples are therefore real responses, not hand-written ones, and
 * `test/openapi-examples.test.js` checks each one against its schema in CI.
 * Lists are cut to two items so the document stays readable. Values that
 * change between runs (times, uptime, ids made up at request time) are left
 * as the run produced them: they are examples, not fixtures.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { SqliteEventStore } from '@soroban-lens/store';
import { createApiServer } from '../dist/index.js';

const specUrl = new URL('../openapi.json', import.meta.url);
const spec = JSON.parse(readFileSync(specUrl, 'utf8'));
const fixture = JSON.parse(readFileSync(new URL('../../../fixtures/testnet-events.json', import.meta.url), 'utf8'));
const specs = JSON.parse(readFileSync(new URL('../../../fixtures/testnet-specs.json', import.meta.url), 'utf8')).specs;

const MAX_ITEMS = 2;
/** Cut every array to MAX_ITEMS, recursively. */
const trim = (value) =>
  Array.isArray(value)
    ? value.slice(0, MAX_ITEMS).map(trim)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, trim(v)]))
      : value;

const store = new SqliteEventStore({ path: ':memory:' });
await store.insertEvents(fixture.events);
for (const record of specs) await store.saveContractSpec(record);
const now = new Date().toISOString();
await store.saveStreamState({ key: 'testnet', cursor: fixture.events.at(-1).pagingToken ?? 'c1', ledger: fixture.events.at(-1).ledger, updatedAt: now, latestLedger: fixture.events.at(-1).ledger + 3, latestLedgerSeenAt: now });

const server = createApiServer({
  store,
  graphql: { enabled: true },
  webhooks: { enabled: true, allowPrivateNetworks: true },
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

const withSpec = specs[0].contractId;
const event = fixture.events.find((e) => e.contractId === withSpec) ?? fixture.events[0];
const contract = event.contractId;

async function call(method, path, { body, accept = 'application/json' } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { accept, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (res.status >= 300) throw new Error(`${method} ${path} -> ${res.status}: ${text}`);
  return accept === 'application/json' ? JSON.parse(text) : text;
}

function setExample(path, method, status, contentType, example) {
  const media = spec.paths[path][method].responses[status].content[contentType];
  media.example = example;
}

const firstLines = (text, n) => `${text.split('\n').slice(0, n).join('\n')}\n`;

try {
  // Raw events hold addresses as XDR; the decoded API response has them as StrKeys.
  const decoded = JSON.stringify(await call('GET', '/events?limit=50'));
  const address = decoded.match(/"(G[A-Z2-7]{55})"/)?.[1];
  if (!address) throw new Error('no G address in the decoded fixture events');
  const json = [
    ['/health', '/health'],
    ['/stats', '/stats'],
    ['/status', '/status'],
    ['/contracts', '/contracts?limit=2'],
    ['/contracts/{contractId}/events', `/contracts/${contract}/events?limit=2`],
    ['/contracts/{contractId}/activity', `/contracts/${contract}/activity`],
    ['/contracts/{contractId}/stats', `/contracts/${contract}/stats`],
    ['/contracts/{contractId}/spec', `/contracts/${withSpec}/spec`],
    ['/contracts/{contractId}/topics', `/contracts/${contract}/topics`],
    ['/events', '/events?limit=2'],
    ['/events/{eventId}', `/events/${event.id}`],
    ['/transactions/{txHash}', `/transactions/${event.txHash}`],
    ['/addresses/{address}', `/addresses/${address}`],
  ];
  for (const [template, path] of json) setExample(template, 'get', '200', 'application/json', trim(await call('GET', path)));

  for (const template of ['/events', '/contracts/{contractId}/events']) {
    const path = template === '/events' ? '/events?limit=2' : `/contracts/${contract}/events?limit=2`;
    setExample(template, 'get', '200', 'text/csv', firstLines(await call('GET', `${path}&format=csv`, { accept: 'text/csv' }), 3));
    setExample(template, 'get', '200', 'application/x-ndjson', firstLines(await call('GET', path, { accept: 'application/x-ndjson' }), 2));
  }

  const sample = trim(await call('GET', `/events/${event.id}`));
  setExample('/events/stream', 'get', '200', 'text/event-stream', `id: ${sample.id}\ndata: ${JSON.stringify(sample)}\n\n`);

  // The document itself: only its opening, not a copy of the whole spec.
  setExample('/openapi.json', 'get', '200', 'application/json', {
    openapi: spec.openapi,
    info: { title: spec.info.title, version: spec.info.version },
    paths: { '/health': { get: { summary: spec.paths['/health'].get.summary ?? 'Health' } } },
  });

  const query = `{ contract(id: "${contract}") { contractId eventCount } }`;
  const gql = trim(await call('POST', '/graphql', { body: { query } }));
  setExample('/graphql', 'post', '200', 'application/json', gql);
  setExample('/graphql', 'get', '200', 'application/json', gql);

  const request = { url: 'https://hooks.example.org/lens', filter: { contractId: contract } };
  spec.paths['/webhooks'].post.requestBody.content['application/json'].example = request;
  // Registered against a local address (allowed here) so nothing is ever sent
  // anywhere; the example then shows the public URL from the request.
  const created = await call('POST', '/webhooks', { body: { ...request, url: 'http://127.0.0.1:9/lens-hook' } });
  created.url = request.url;
  // The secret is only ever returned here; the example must not look like a real one.
  if (typeof created.secret === 'string') created.secret = 'whsec_example_shown_once_store_it_now';
  setExample('/webhooks', 'post', '201', 'application/json', created);
  const withPublicUrl = (w) => ({ ...w, url: request.url });
  const listed = await call('GET', '/webhooks');
  setExample('/webhooks', 'get', '200', 'application/json', { ...listed, webhooks: listed.webhooks.map(withPublicUrl) });
  setExample('/webhooks/{webhookId}', 'get', '200', 'application/json', withPublicUrl(await call('GET', `/webhooks/${created.id}`)));
  setExample('/webhooks/{webhookId}/dead-letters', 'get', '200', 'application/json', await call('GET', `/webhooks/${created.id}/dead-letters`));
  const deleted = await call('DELETE', `/webhooks/${created.id}`);
  setExample('/webhooks/{webhookId}', 'delete', '200', 'application/json', deleted.url ? withPublicUrl(deleted) : deleted);
} finally {
  server.close();
  await once(server, 'close');
  await store.close();
}

// The same layout as the committed file: two-space JSON, non-ASCII escaped.
const out = JSON.stringify(spec, null, 2).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
writeFileSync(specUrl, `${out}\n`);
process.stderr.write('openapi.json examples updated\n');
