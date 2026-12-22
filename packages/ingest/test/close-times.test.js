// #363: ledger close times come with the events, so a page costs one RPC call.
//
// Each event in a `getEvents` response carries `ledgerClosedAt`; the poller and
// the stores read close times from there. This replays the committed testnet
// recording through a client that counts every RPC method call and pins down:
//   - one `getEvents` call per page, and no ledger lookup of any kind
//     (`getLedgers`, `getLedger`, `getLatestLedger`, ...) for close times;
//   - every event's close time is exactly the one the RPC returned.
// A change that starts fetching close times separately (e.g. a `getLedgers`
// call per page, which also returns each ledger's full metadata) fails here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
// Imported from their modules rather than ../dist/index.js, which on main
// re-exports a missing ./contract-reload.js and so can't be loaded.
import { EventPoller } from '../dist/poller.js';
import { MemoryCursorStore } from '../dist/cursor.js';
import { RecordedRpcClient } from '../dist/recorded-client.js';

const SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const RECORDING = fileURLToPath(new URL('../../../fixtures/testnet-getevents-recording.json', import.meta.url));

/** Wraps `client` so every method call is counted by name. */
function counting(client) {
  const calls = new Map();
  const proxy = new Proxy(client, {
    get(target, property) {
      // Read with the real client as receiver: it uses private class fields.
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function' || typeof property !== 'string') return value;
      return (...args) => {
        calls.set(property, (calls.get(property) ?? 0) + 1);
        return value.apply(target, args);
      };
    },
  });
  return { proxy, calls };
}

async function replay() {
  const { proxy, calls } = counting(await RecordedRpcClient.load(RECORDING));
  const poller = new EventPoller(
    {
      contractIds: [SAC],
      startLedger: 4695000,
      endLedger: 4695400,
      pageSize: 2,
      networkPassphrase: 'Test SDF Network ; September 2015',
    },
    { client: proxy, cursors: new MemoryCursorStore(), sleep: async () => {} },
  );
  const batches = [];
  for await (const batch of poller.stream()) batches.push(batch);
  return { batches, calls };
}

test('a page of events costs exactly one RPC call, with no ledger lookups for close times (#363)', async () => {
  const { batches, calls } = await replay();
  assert.equal(batches.length, 2, 'the recording holds two pages');

  const pageCalls = calls.get('getEvents') ?? 0;
  assert.equal(pageCalls, batches.length, 'one getEvents call per page');

  // Startup reads the network and the retention window once; nothing else is called.
  assert.deepEqual(Object.fromEntries(calls), { getNetwork: 1, retention: 1, getEvents: batches.length });
  for (const method of calls.keys()) {
    assert.doesNotMatch(method, /ledger/i, `close times must not need a ${method} call`);
  }
});

test('close times are exactly the ones getEvents returned (#363)', async () => {
  const recording = JSON.parse(readFileSync(RECORDING, 'utf8'));
  const recorded = new Map(
    recording.exchanges
      .filter((exchange) => exchange.method === 'getEvents')
      .flatMap((exchange) => exchange.response.events ?? [])
      .map((event) => [event.id, event.ledgerClosedAt]),
  );

  const { batches } = await replay();
  const events = batches.flatMap((batch) => batch.events);
  assert.equal(events.length, recorded.size, 'every recorded event was replayed');
  for (const event of events) {
    assert.equal(event.ledgerClosedAt, recorded.get(event.id), `close time of ${event.id}`);
  }
  assert.deepEqual(
    events.map((event) => [event.ledger, event.ledgerClosedAt]),
    [
      [4695317, '2026-09-15T19:22:52Z'],
      [4695318, '2026-09-15T19:22:57Z'],
      [4695319, '2026-09-15T19:23:02Z'],
    ],
  );
});
