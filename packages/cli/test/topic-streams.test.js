import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { EventPoller, RecordedRpcClient } from '@soroban-lens/ingest';
import { SqliteEventStore } from '@soroban-lens/store';
import { StoreBackedCursors } from '../dist/index.js';

// #356 through Module 2: a topic-only stream (no contract id) from a real
// testnet recording with events from three contracts, stored in SQLite with
// its cursor kept in the same database, the way `lens index` runs it.
const RECORDING = fileURLToPath(new URL('../../../fixtures/testnet-topic-recording.json', import.meta.url));

test('a topic-only stream stores events from every matching contract, with one stream cursor', async () => {
  const fixture = JSON.parse(await readFile(RECORDING, 'utf8'));
  const pages = fixture.exchanges.filter((e) => e.method === 'getEvents');
  const recorded = pages.flatMap((p) => p.response.events);
  const { topics } = pages[0].args.filters[0];

  const store = new SqliteEventStore({ path: ':memory:' });
  const cursors = new StoreBackedCursors(store);
  const poller = new EventPoller(
    { contractIds: [], topics, startLedger: pages[0].args.startLedger, pageSize: 10 },
    { client: new RecordedRpcClient(fixture), cursors },
  );
  let batches = 0;
  for await (const batch of poller.stream()) {
    await store.insertEvents(batch.events);
    if (++batches === 2) break;
  }

  const stored = (await store.queryEvents({ order: 'asc', limit: 100 })).events;
  assert.deepEqual(stored.map((e) => e.id).sort(), recorded.map((e) => e.id).sort());
  const contracts = new Set(stored.map((e) => e.contractId));
  assert.equal(contracts.size, 3, 'events from all three contracts are stored');

  // One position for the whole stream, in the database, under the topic-only key.
  const saved = await cursors.load(poller.cursorKey);
  assert.equal(saved?.cursor, pages[0].response.cursor);
  await store.close();
});
