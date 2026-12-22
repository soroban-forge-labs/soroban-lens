import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { EventPoller, IngestMetrics, MemoryCursorStore, TransactionSourceResolver } from '@soroban-lens/ingest';
import { SqliteEventStore } from '@soroban-lens/store';
import { PageStore, pageRetryFromEnv, pageStoreFromEnv, txSourcesEnabled } from '../dist/page-store.js';
import { applyStartDate, StartDateError } from '../dist/start-date.js';
import { resolveConfig } from '../dist/index.js';

// How `lens index` stores pages: retried from the page's own cursor on a
// store failure (#364), with transaction sources when asked for (#358).
const EVENTS = fileURLToPath(new URL('../../../fixtures/testnet-events.json', import.meta.url));
const RECORDING = fileURLToPath(new URL('../../../fixtures/testnet-transaction-sources.json', import.meta.url));
const byId = (a, b) => (a.id < b.id ? -1 : 1);

function nodeClient(events) {
  const tip = Math.max(...events.map((e) => e.ledger));
  return {
    rpcUrl: 'https://soroban-testnet.stellar.org',
    async retention() { return { latestLedger: tip, oldestLedger: 1 }; },
    async getEvents({ startLedger, cursor, limit }) {
      const page = (cursor ? events.filter((e) => e.id > cursor) : events.filter((e) => e.ledger >= startLedger)).slice(0, limit);
      return { events: page, cursor: page.at(-1)?.id ?? cursor ?? 'start', latestLedger: tip, oldestLedger: 1 };
    },
  };
}

test('a store failure mid-page is retried from its cursor: every event stored once, in SQLite', async () => {
  const events = JSON.parse(await readFile(EVENTS, 'utf8')).events.sort(byId);
  const store = new SqliteEventStore({ path: ':memory:' });
  // The second write lands half its page, then fails.
  const insert = store.insertEvents.bind(store);
  let writes = 0;
  store.insertEvents = async (batch) => {
    if (++writes === 2) {
      await insert(batch.slice(0, 2));
      throw new Error('SQLITE_IOERR: disk I/O error');
    }
    return insert(batch);
  };
  const metrics = new IngestMetrics();
  const logs = [];
  const pages = new PageStore({ store, log: (m) => logs.push(m) });
  const poller = new EventPoller({ contractIds: [], pageSize: 5, startLedger: 1 }, {
    client: nodeClient(events),
    cursors: new MemoryCursorStore(),
    metrics,
    log: (m) => logs.push(m),
    sleep: async () => {},
    processPage: pages.handle,
  });
  let added = 0;
  let seen = 0;
  for await (const batch of poller.stream()) {
    added += pages.lastAdded;
    seen += batch.events.length;
    if (seen >= events.length) break;
  }
  const stored = (await store.queryEvents({ order: 'asc', limit: 1000 })).events.map((e) => e.id);
  assert.deepEqual(stored, events.map((e) => e.id));
  assert.equal(seen, events.length, 'the consumer saw each event once');
  // The retry wrote the page's other events; the two already in were ignored.
  assert.equal(added, events.length - 2);
  assert.match(metrics.render(), /^lens_page_retries_total 1$/m);
  assert.ok(logs.some((m) => m.includes('failed (SQLITE_IOERR: disk I/O error); retry 1/5')));
  await store.close();
});

async function recordedPage() {
  const fixture = JSON.parse(await readFile(RECORDING, 'utf8'));
  // As the RPC client hands them on: RPC leaves the flag out for successful calls.
  const events = fixture.getEvents.events.map((e) => ({ inSuccessfulContractCall: true, ...e }));
  return { fixture, batch: { events, cursor: fixture.getEvents.cursor, latestLedger: fixture.getEvents.latestLedger, oldestLedger: fixture.getEvents.oldestLedger } };
}

function recordedResolver(fixture, calls, { fail } = {}) {
  return new TransactionSourceResolver({
    fetch: async (hash) => {
      calls.push(hash);
      if (fail) throw new Error('RPC unavailable');
      const raw = fixture.transactions[hash] ?? fixture.notFound;
      return { status: raw.status, ledger: raw.ledger, ...(raw.envelopeXdr ? { envelopeXdr: raw.envelopeXdr } : {}) };
    },
  });
}

test('with LENS_TX_SOURCES, each new transaction\'s source is recorded from recorded getTransaction responses', async () => {
  const { fixture, batch } = await recordedPage();
  const store = new SqliteEventStore({ path: ':memory:' });
  const calls = [];
  const pages = new PageStore({ store, txSources: recordedResolver(fixture, calls) });
  await pages.handle(batch);
  assert.equal(pages.lastAdded, 8);
  const hashes = [...new Set(batch.events.map((e) => e.txHash))];
  assert.equal(calls.length, 4, 'one getTransaction per transaction, not per event');
  const sources = await store.getTransactionSources(hashes);
  assert.equal(sources.size, 4);
  const bump = Object.entries(fixture.transactions).find(([, t]) => t.feeBump);
  assert.ok(bump);
  for (const source of sources.values()) assert.match(source, /^G[A-Z2-7]{55}$/);

  // A restart with a cold cache: hashes already stored are not looked up again.
  const after = [];
  await new PageStore({ store, txSources: recordedResolver(fixture, after) }).handle(batch);
  assert.deepEqual(after, []);
  await store.close();
});

test('a failed source lookup is logged and the page still counts as stored', async () => {
  const { fixture, batch } = await recordedPage();
  const store = new SqliteEventStore({ path: ':memory:' });
  const logs = [];
  const pages = new PageStore({ store, txSources: recordedResolver(fixture, [], { fail: true }), log: (m) => logs.push(m) });
  await pages.handle(batch);
  assert.equal(pages.lastAdded, 8);
  assert.deepEqual(logs, ['transaction sources skipped for this page: RPC unavailable']);
  assert.equal((await store.getTransactionSources(batch.events.map((e) => e.txHash))).size, 0);
  await store.close();
});

test('a transaction the node no longer has is reported, not fatal', async () => {
  const { fixture, batch } = await recordedPage();
  const gone = { ...batch.events[0], id: '0000000000000000001-0000000001', txHash: fixture._source.notFoundHash };
  const store = new SqliteEventStore({ path: ':memory:' });
  const logs = [];
  await new PageStore({ store, txSources: recordedResolver(fixture, []), log: (m) => logs.push(m) })
    .handle({ ...batch, events: [...batch.events, gone] });
  assert.deepEqual(logs, ['transaction sources: 1 transaction(s) no longer on the RPC node']);
  await store.close();
});

test('LENS_TX_SOURCES is off by default; LENS_PAGE_RETRIES sets the retries', () => {
  assert.equal(txSourcesEnabled({}), false);
  for (const on of ['1', 'true', 'YES', ' on ']) assert.equal(txSourcesEnabled({ LENS_TX_SOURCES: on }), true);
  for (const off of ['', '0', 'false', 'off']) assert.equal(txSourcesEnabled({ LENS_TX_SOURCES: off }), false);
  assert.throws(() => txSourcesEnabled({ LENS_TX_SOURCES: 'sometimes' }), /LENS_TX_SOURCES must be true or false/);

  assert.deepEqual(pageRetryFromEnv({}), {});
  assert.deepEqual(pageRetryFromEnv({ LENS_PAGE_RETRIES: '0' }), { retries: 0 });
  assert.throws(() => pageRetryFromEnv({ LENS_PAGE_RETRIES: '-1' }), /non-negative integer/);

  const store = new SqliteEventStore({ path: ':memory:' });
  const logs = [];
  const base = { store, rpcUrl: 'https://soroban-testnet.stellar.org', headers: {}, retry: {}, log: (m) => logs.push(m) };
  pageStoreFromEnv({ ...base, env: {} });
  assert.deepEqual(logs, []);
  pageStoreFromEnv({ ...base, env: { LENS_TX_SOURCES: 'true' } });
  assert.match(logs[0], /one getTransaction per new transaction/);
  void store.close();
});

// ── #362: lens index --start-date ─────────────────────────────────────────────

const FAKE_LEDGERS = {
  async bounds() { return { oldest: { ledger: 1000, closeTime: 1_000_000 }, latest: { ledger: 1999, closeTime: 1_005_000 } }; },
  async closeTime(ledger) { return 1_000_000 + (ledger - 1000) * 5; },
};

test('lens index --start-date sets the start ledger, and refuses to sit beside --start-ledger', async () => {
  const config = resolveConfig({ network: 'testnet' }, {});
  const logs = [];
  await applyStartDate(config, new Date(1_002_501 * 1000).toISOString(), (m) => logs.push(m), FAKE_LEDGERS);
  assert.equal(config.startLedger, 1501);
  assert.match(logs[0], /is ledger 1501 \(closed .*\), found in \d+ lookups; streams with a saved cursor resume from it instead/);

  await applyStartDate(config, undefined, () => {}, FAKE_LEDGERS);
  assert.equal(config.startLedger, 1501, 'no date, no change');

  await assert.rejects(applyStartDate(config, '2026-03-01', () => {}, FAKE_LEDGERS), StartDateError);
  const fresh = resolveConfig({ network: 'testnet' }, {});
  await assert.rejects(applyStartDate(fresh, '1970-01-01', () => {}, FAKE_LEDGERS), /before this RPC node's retention/);
  await assert.rejects(applyStartDate(fresh, 'soon', () => {}, FAKE_LEDGERS), /ISO 8601/);
  assert.equal(fresh.startLedger, undefined);
});
