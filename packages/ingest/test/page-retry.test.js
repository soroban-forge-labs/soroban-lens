import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { EventPoller, IngestMetrics, MemoryCursorStore } from '../dist/index.js';

// #364: a page whose store fails is fetched again from its own starting
// cursor, without going back through the stream's startup path.
const FIXTURE = fileURLToPath(new URL('../../../fixtures/testnet-events.json', import.meta.url));
const byId = (a, b) => (a.id < b.id ? -1 : 1);

async function chain() {
  return JSON.parse(await readFile(FIXTURE, 'utf8')).events.sort(byId);
}

/** A node serving `events` by cursor, counting every call. */
function nodeClient(events) {
  const tip = Math.max(...events.map((e) => e.ledger));
  return {
    rpcUrl: 'https://soroban-testnet.stellar.org',
    calls: { retention: 0, getNetwork: 0, getEvents: [] },
    async retention() {
      this.calls.retention++;
      return { latestLedger: tip, oldestLedger: 1 };
    },
    async getNetwork() {
      this.calls.getNetwork++;
      return { passphrase: 'Test SDF Network ; September 2015' };
    },
    async getEvents({ startLedger, cursor, limit }) {
      this.calls.getEvents.push({ startLedger, cursor });
      const page = (cursor ? events.filter((e) => e.id > cursor) : events.filter((e) => e.ledger >= startLedger)).slice(0, limit);
      return { events: page, cursor: page.at(-1)?.id ?? cursor ?? 'start', latestLedger: tip, oldestLedger: 1 };
    },
  };
}

/** A store keyed by id that, when told to, writes part of a page and then fails. */
function flakyStore() {
  const rows = new Map();
  const store = {
    rows,
    writes: 0,
    failNext: 0,
    async insert(events) {
      this.writes++;
      if (this.failNext > 0) {
        this.failNext--;
        // Half the page lands before the failure, as a crash mid-transaction
        // without one would leave it.
        for (const e of events.slice(0, Math.ceil(events.length / 2))) rows.set(e.id, (rows.get(e.id) ?? 0) + 1);
        throw new Error('SQLITE_BUSY: database is locked');
      }
      for (const e of events) rows.set(e.id, (rows.get(e.id) ?? 0) + 1);
    },
  };
  return store;
}

function savedCursors() {
  const cursors = new MemoryCursorStore();
  const saves = [];
  const save = cursors.save.bind(cursors);
  cursors.save = async (key, state) => {
    saves.push(state.cursor);
    return save(key, state);
  };
  return { cursors, saves };
}

test('a single store failure is retried from the same cursor and the stream carries on with no duplicates', async () => {
  const events = await chain();
  assert.ok(events.length > 12, 'the fixture has several pages of 5');
  const client = nodeClient(events);
  const store = flakyStore();
  const { cursors, saves } = savedCursors();
  const metrics = new IngestMetrics();
  const sleeps = [];
  const logs = [];
  store.failNext = 0;
  let pages = 0;
  const poller = new EventPoller(
    { contractIds: [], pageSize: 5, startLedger: 1, networkPassphrase: 'Test SDF Network ; September 2015' },
    {
      client,
      cursors,
      metrics,
      log: (m) => logs.push(m),
      sleep: async (ms) => { sleeps.push(ms); },
      processPage: async (batch) => {
        // The second page fails once.
        if (++pages === 2) store.failNext = 1;
        await store.insert(batch.events);
      },
      pageRetry: { baseDelayMs: 100 },
    },
  );
  const yielded = [];
  for await (const batch of poller.stream()) {
    yielded.push(...batch.events.map((e) => e.id));
    if (yielded.length >= events.length) break;
  }

  // Every event stored exactly once by the consumer's view, and present once in the store.
  assert.deepEqual(yielded, events.map((e) => e.id));
  assert.deepEqual([...store.rows.keys()].sort(), events.map((e) => e.id));
  // The rows the failed attempt wrote were written again on the retry; an
  // idempotent store (INSERT OR IGNORE) keeps one row each.
  assert.equal(Math.max(...store.rows.values()), 2);

  // The second page was asked for twice, from the same cursor.
  const reads = client.calls.getEvents;
  assert.deepEqual(reads[1], reads[2]);
  assert.equal(reads[1].cursor, events[4].id);
  // Its cursor was not saved until the retry succeeded.
  assert.deepEqual(saves.slice(0, 2), [events[4].id, events[9].id]);
  assert.equal(new Set(saves).size, saves.length, 'no cursor saved twice');

  // No trip through the startup path: the network and retention were read once.
  assert.equal(client.calls.getNetwork, 1);
  assert.equal(client.calls.retention, 1);

  assert.ok(logs.some((m) => /^page from ledger \d+ failed \(SQLITE_BUSY: database is locked\); retry 1\/5 from the same cursor in \d+ms$/.test(m)), logs.join('\n'));
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] >= 0 && sleeps[0] <= 200, `backoff ${sleeps[0]}`);
  assert.match(metrics.render(), /^lens_page_retries_total 1$/m);
});

test('a page that keeps failing gives up after the retries, as before, with its cursor unsaved', async () => {
  const events = await chain();
  const client = nodeClient(events);
  const { cursors, saves } = savedCursors();
  const metrics = new IngestMetrics();
  let attempts = 0;
  const poller = new EventPoller({ contractIds: [], pageSize: 5, startLedger: 1 }, {
    client,
    cursors,
    metrics,
    sleep: async () => {},
    processPage: async () => {
      attempts++;
      throw new Error('disk full');
    },
    pageRetry: { retries: 2 },
  });
  await assert.rejects(async () => {
    for await (const _ of poller.stream()) { /* never reached */ }
  }, /disk full/);
  assert.equal(attempts, 3, 'the first try and two retries');
  assert.deepEqual(saves, []);
  assert.match(metrics.render(), /^lens_page_retries_total 2$/m);
});

test('retries 0 fails at once; without a page handler pages are only yielded', async () => {
  const events = await chain();
  const failing = new EventPoller({ contractIds: [], pageSize: 5, startLedger: 1 }, {
    client: nodeClient(events),
    sleep: async () => assert.fail('no backoff with retries: 0'),
    processPage: async () => { throw new Error('nope'); },
    pageRetry: { retries: 0 },
  });
  await assert.rejects(async () => {
    for await (const _ of failing.stream()) { /* never reached */ }
  }, /nope/);

  const plain = new EventPoller({ contractIds: [], pageSize: 5, startLedger: 1 }, { client: nodeClient(events) });
  const first = await plain.stream().next();
  assert.equal(first.value.events.length, 5);
  assert.throws(
    () => new EventPoller({ contractIds: [] }, { client: nodeClient(events), processPage: async () => {}, pageRetry: { retries: -1 } }),
    RangeError,
  );
});

test('the metric starts at zero', () => {
  assert.match(new IngestMetrics().render(), /^lens_page_retries_total 0$/m);
  assert.match(new IngestMetrics().render(), /^lens_tx_source_lookups_total 0$/m);
});
