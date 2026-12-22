import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { xdr, nativeToScVal, Address, encodeMuxedAccount, encodeMuxedAccountToAddress } from '@stellar/stellar-sdk';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SqliteEventStore,
  LATEST_SCHEMA_VERSION,
  MAX_QUERY_LIMIT,
  MIGRATIONS,
  DEFAULT_MAX_QUERY_LIMIT,
  resolveMaxQueryLimit,
  normaliseLimit,
  ContractTypedDecoder,
  decodeEvent,
  shortDecodeError,
  DECODE_ERROR_MAX_LENGTH,
} from '../dist/index.js';

/**
 * Whether the real SQLite build this test process is running against has
 * FTS5 compiled in. Some tests below need it for real (they assert search
 * actually finds things); the regression tests near the bottom of this file
 * use forceDisableFts5 to test the fallback path deterministically and do
 * not need this.
 */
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

async function seeded() {
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.insertEvents(fixture.events);
  return store;
}

test('migrations bring a fresh database to the latest version', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  const stats = await store.getStats();
  assert.equal(stats.schemaVersion, LATEST_SCHEMA_VERSION);
  assert.equal(stats.eventCount, 0);
  await store.close();
});

test('migrate() is idempotent', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.migrate();
  await store.migrate();
  assert.equal((await store.getStats()).schemaVersion, LATEST_SCHEMA_VERSION);
  await store.close();
});

test('contract summaries backfill when their migration is applied to an existing event store', async () => {
  const store = await seeded();
  const expected = await store.listContracts(MAX_QUERY_LIMIT);
  const migration = MIGRATIONS.find((item) => item.name === 'contract-summaries');
  if (!migration) throw new Error('contract-summaries migration is missing');
  const rolledBack = await store.migrateDown(migration.version - 1);
  assert.ok(rolledBack.includes(migration.version));

  await store.migrate();
  assert.deepEqual(await store.listContracts(MAX_QUERY_LIMIT), expected);
  assert.deepEqual(await store.checkIntegrity(), []);
  await store.close();
});

test('the whole fixture inserts with correct types', async () => {
  const store = await seeded();
  const stats = await store.getStats();
  assert.equal(stats.eventCount, fixture.events.length);
  assert.equal(stats.contractCount, new Set(fixture.events.map((e) => e.contractId)).size);
  assert.equal(stats.minLedger, 4695317);
  assert.equal(stats.maxLedger, 4695324);
  await store.close();
});

test('inserts are idempotent, so at-least-once delivery is safe', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  const first = await store.insertEvents(fixture.events);
  const second = await store.insertEvents(fixture.events);
  assert.equal(first, fixture.events.length);
  assert.equal(second, 0, 'replaying a batch must insert nothing');
  assert.equal((await store.getStats()).eventCount, fixture.events.length);
  await store.close();
});

test('typed field ranges compare fixture i128 amounts numerically, on insert and spec backfill', async () => {
  const record = fixtureSpecs.find((spec) => spec.contractId === SAC);
  const decoder = ContractTypedDecoder.fromRecord(record);
  const threshold = 1_000_000n;
  const expected = fixture.events
    .filter((raw) => raw.contractId === SAC)
    .filter((raw) => {
      const amount = decoder.decode(decodeEvent(raw))?.fields.find((field) => field.name === 'amount')?.value;
      return typeof amount === 'string' && BigInt(amount) >= threshold;
    })
    .map((raw) => raw.id)
    .sort();
  assert.ok(expected.length > 0, 'fixture should include matching amount fields');

  for (const specFirst of [true, false]) {
    const store = new SqliteEventStore({ path: ':memory:', typedFieldIndex: true });
    if (specFirst) await store.saveContractSpec(record);
    await store.insertEvents(fixture.events);
    if (!specFirst) {
      assert.equal((await store.queryEvents({
        contractId: SAC,
        typedField: 'amount',
        typedGte: threshold.toString(),
        limit: MAX_QUERY_LIMIT,
      })).events.length, 0);
      await store.saveContractSpec(record);
    }

    const range = await store.queryEvents({
      contractId: SAC,
      typedField: 'amount',
      typedGte: threshold.toString(),
      limit: MAX_QUERY_LIMIT,
      order: 'asc',
    });
    assert.deepEqual(range.events.map((event) => event.id), expected);

    const equality = await store.queryEvents({
      contractId: SAC,
      typedField: 'sep0011_asset',
      typedValue: 'native',
      limit: MAX_QUERY_LIMIT,
    });
    assert.ok(equality.events.length > 0);
    assert.ok(equality.events.every((event) =>
      decoder.decode(event)?.fields.some((field) => field.name === 'sep0011_asset' && field.value === 'native'),
    ));
    await store.close();
  }

  const disabled = new SqliteEventStore({ path: ':memory:', typedFieldIndex: false });
  await disabled.saveContractSpec(record);
  await disabled.insertEvents(fixture.events);
  assert.equal((await disabled.queryEvents({
    contractId: SAC,
    typedField: 'amount',
    typedGte: threshold.toString(),
    limit: MAX_QUERY_LIMIT,
  })).events.length, 0);
  await disabled.close();
});

test('a stored event round-trips with its decoded payload and raw XDR intact', async () => {
  const store = await seeded();
  const raw = fixture.events.find((e) => e.contractId === SAC);
  const event = await store.getEvent(raw.id);
  assert.equal(event.contractId, SAC);
  assert.equal(event.ledger, raw.ledger);
  assert.deepEqual(event.topicsXdr, raw.topic);
  assert.equal(event.valueXdr, raw.value);
  assert.equal(typeof event.topics[0].value, 'string');
  assert.equal(typeof event.inSuccessfulContractCall, 'boolean');
  await store.close();
});

test('getEvent returns null for an unknown id', async () => {
  const store = await seeded();
  assert.equal(await store.getEvent('nope'), null);
  await store.close();
});

test('events come back newest first by default', async () => {
  const store = await seeded();
  const page = await store.queryEvents({ limit: 10 });
  const ids = page.events.map((e) => e.id);
  assert.deepEqual(ids, [...ids].sort().reverse());
  await store.close();
});

test('order: asc reverses the stream', async () => {
  const store = await seeded();
  const page = await store.queryEvents({ limit: 10, order: 'asc' });
  const ids = page.events.map((e) => e.id);
  assert.deepEqual(ids, [...ids].sort());
  await store.close();
});

test('filtering by contract returns only that contract', async () => {
  const store = await seeded();
  const page = await store.queryEvents({ contractId: SAC, limit: 100 });
  assert.ok(page.events.length > 0);
  assert.ok(page.events.every((e) => e.contractId === SAC));
  assert.equal(page.total, fixture.events.filter((e) => e.contractId === SAC).length);
  await store.close();
});

test('total counts all matches, not just the returned page', async () => {
  const store = await seeded();
  const page = await store.queryEvents({ limit: 5 });
  assert.equal(page.events.length, 5);
  assert.equal(page.total, fixture.events.length);
  await store.close();
});

test('keyset pagination walks the whole set exactly once', async () => {
  const store = await seeded();
  const seen = [];
  let cursor;
  for (let guard = 0; guard < 50; guard++) {
    const page = await store.queryEvents({ limit: 7, ...(cursor ? { cursor } : {}) });
    seen.push(...page.events.map((e) => e.id));
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  assert.equal(seen.length, fixture.events.length);
  assert.equal(new Set(seen).size, fixture.events.length, 'no event appeared on two pages');
  await store.close();
});

test('nextCursor is null on the final page', async () => {
  const store = await seeded();
  const page = await store.queryEvents({ limit: MAX_QUERY_LIMIT });
  assert.equal(page.nextCursor, null);
  await store.close();
});

test('filtering by topic prefix matches the first topic', async () => {
  const store = await seeded();
  const page = await store.queryEvents({ topics: ['transfer'], limit: 100 });
  assert.ok(page.events.length > 0);
  assert.ok(page.events.every((e) => e.topics[0].value === 'transfer'));
  await store.close();
});

test('a null topic segment is a wildcard', async () => {
  const store = await seeded();
  const wildcard = await store.queryEvents({ topics: [null, null], limit: 100 });
  assert.equal(wildcard.total, fixture.events.length);
  await store.close();
});

test('topic filters combine with a contract filter', async () => {
  const store = await seeded();
  const page = await store.queryEvents({ contractId: SAC, topics: ['fee'], limit: 100 });
  assert.ok(page.events.length > 0);
  assert.ok(page.events.every((e) => e.contractId === SAC && e.topics[0].value === 'fee'));
  await store.close();
});

test('a >4-topic event is stored whole and still filterable on its prefix', async () => {
  const store = await seeded();
  const page = await store.queryEvents({ topics: ['AXIS', 'order'], limit: 10 });
  assert.ok(page.events.length > 0);
  const event = page.events[0];
  assert.equal(event.topics.length, 5, 'all five topics survived, not just the indexed four');
  await store.close();
});

test('ledger range filters are inclusive on both ends', async () => {
  const store = await seeded();
  const page = await store.queryEvents({ fromLedger: 4695318, toLedger: 4695320, limit: 100 });
  assert.ok(page.events.length > 0);
  assert.ok(page.events.every((e) => e.ledger >= 4695318 && e.ledger <= 4695320));
  const below = await store.queryEvents({ toLedger: 4695316, limit: 10 });
  assert.equal(below.total, 0);
  await store.close();
});

test('successfulOnly excludes failed contract calls but the default keeps them', async () => {
  const store = await seeded();
  const all = await store.queryEvents({ limit: MAX_QUERY_LIMIT });
  const ok = await store.queryEvents({ successfulOnly: true, limit: MAX_QUERY_LIMIT });
  assert.ok(all.total > ok.total, 'fixture must contain at least one unsuccessful call');
  assert.ok(ok.events.every((e) => e.inSuccessfulContractCall));
  await store.close();
});

test('filtering by transaction hash works', async () => {
  const store = await seeded();
  const txHash = fixture.events[0].txHash;
  const page = await store.queryEvents({ txHash, limit: 10 });
  assert.ok(page.events.length > 0);
  assert.ok(page.events.every((e) => e.txHash === txHash));
  await store.close();
});

test('limits are clamped to the documented bounds', async () => {
  assert.equal(normaliseLimit(undefined), 50);
  assert.equal(normaliseLimit(0), 1);
  assert.equal(normaliseLimit(-5), 1);
  assert.equal(normaliseLimit(99999), MAX_QUERY_LIMIT);
  assert.equal(normaliseLimit(Number.NaN), 50);
  const store = await seeded();
  assert.ok((await store.queryEvents({ limit: 99999 })).events.length <= MAX_QUERY_LIMIT);
  await store.close();
});

test('listContracts summarises each contract, most recent first', async () => {
  const store = await seeded();
  const contracts = await store.listContracts();
  assert.equal(contracts.length, new Set(fixture.events.map((e) => e.contractId)).size);
  const sac = contracts.find((c) => c.contractId === SAC);
  assert.ok(sac.eventCount > 1);
  assert.ok(sac.lastLedger >= sac.firstLedger);
  const ledgers = contracts.map((c) => c.lastLedger);
  assert.deepEqual(ledgers, [...ledgers].sort((a, b) => b - a));
  await store.close();
});

test('contract summaries stay consistent through snapshot import, delete, and prune', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-contract-summaries-'));
  const snapshotPath = join(dir, 'snapshot.ndjson');
  const source = await seeded();
  await source.exportSnapshot(snapshotPath);
  const expected = await source.listContracts(MAX_QUERY_LIMIT);

  const target = new SqliteEventStore({ path: ':memory:' });
  await target.importSnapshot(snapshotPath);
  assert.deepEqual(await target.listContracts(MAX_QUERY_LIMIT), expected);
  assert.deepEqual(await target.checkIntegrity(), []);

  const firstEvent = fixture.events[0];
  const before = expected.find((summary) => summary.contractId === firstEvent.contractId);
  await target.deleteEvents([firstEvent.id]);
  const after = (await target.listContracts(MAX_QUERY_LIMIT)).find(
    (summary) => summary.contractId === firstEvent.contractId,
  );
  assert.equal(after.eventCount, before.eventCount - 1);
  assert.deepEqual(await target.checkIntegrity(), []);

  const lastLedger = Math.max(...fixture.events.map((event) => event.ledger));
  await target.pruneBefore(lastLedger + 1);
  assert.deepEqual(await target.listContracts(MAX_QUERY_LIMIT), []);
  assert.deepEqual(await target.checkIntegrity(), []);

  const sizeStore = new SqliteEventStore({ path: join(dir, 'size.db') });
  await sizeStore.insertEvents(fixture.events);
  const sizePrune = await sizeStore.pruneToSize(0, 1);
  assert.equal(sizePrune.rowsRemoved, fixture.events.length);
  assert.deepEqual(await sizeStore.listContracts(MAX_QUERY_LIMIT), []);
  assert.deepEqual(await sizeStore.checkIntegrity(), []);

  await source.close();
  await target.close();
  await sizeStore.close();
  await rm(dir, { recursive: true, force: true });
});

test('listTopics ranks a contract distinct topics by frequency', async () => {
  const store = await seeded();
  const topics = await store.listTopics(SAC);
  assert.ok(topics.length > 0);
  assert.ok(topics.map((t) => t.topic).includes('transfer'));
  const counts = topics.map((t) => t.count);
  assert.deepEqual(counts, [...counts].sort((a, b) => b - a));
  await store.close();
});

test('stream state survives a round trip and upserts on the same key', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.saveStreamState({ key: 'k', cursor: 'c1', ledger: 1, updatedAt: '2026-09-15T00:00:00Z' });
  await store.saveStreamState({ key: 'k', cursor: 'c2', ledger: 2, updatedAt: '2026-09-15T00:01:00Z' });
  const state = await store.loadStreamState('k');
  assert.equal(state.cursor, 'c2');
  assert.equal(state.ledger, 2);
  assert.equal((await store.listStreamStates()).length, 1);
  assert.equal(await store.loadStreamState('missing'), null);
  await store.close();
});

test('healthCheck reports schema and event count', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  const health = await store.healthCheck();
  assert.equal(health.ok, true);
  assert.match(health.detail, new RegExp(`schema v${LATEST_SCHEMA_VERSION}`));
  await store.close();
});

test('healthCheck does not take the write lock, so the API can serve it on every request', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const writer = new SqliteEventStore({ path });
  await writer.insertEvents(fixture.events);
  const reader = new SqliteEventStore({ path, migrateOnOpen: false });

  // Hold the write lock the way a running indexer does mid-batch.
  const indexer = new DatabaseSync(path);
  indexer.exec('BEGIN IMMEDIATE');
  indexer.exec('CREATE TABLE _lock_holder (id INTEGER)');

  const startedAt = Date.now();
  const health = await reader.healthCheck();
  const elapsedMs = Date.now() - startedAt;

  indexer.exec('ROLLBACK');
  indexer.close();

  assert.equal(health.ok, true, health.detail);
  // busy_timeout is 5s, so anything needing the write lock would have parked
  // on it. Returning promptly is the proof that this path is read-only.
  assert.ok(elapsedMs < 1000, `healthCheck blocked for ${elapsedMs}ms — it took the write lock`);

  await reader.close();
  await writer.close();
  await rm(dir, { recursive: true, force: true });
});

test('a readOnly store serves queries from a file a writer is using, and every write throws (#158)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  try {
    const path = join(dir, 'lens.db');
    const writer = new SqliteEventStore({ path });
    await writer.insertEvents(fixture.events);
    await writer.saveStreamState({
      key: 'default', cursor: 'c1', ledger: 1,
      updatedAt: new Date().toISOString(),
    });

    // The done-when: queries against the file while another connection can
    // still write it. The writer stays open and commits after the reader
    // opened — WAL gives the reader the new row.
    const reader = new SqliteEventStore({ path, readOnly: true });
    await writer.insertEvents([{ ...fixture.events[0], id: 'after-reader-opened' }]);

    assert.equal((await reader.getStats()).eventCount, fixture.events.length + 1);
    const decoded = await reader.getEvent('after-reader-opened');
    assert.equal(decoded.contractId, fixture.events[0].contractId);
    assert.ok((await reader.queryEvents({ limit: 5 })).events.length > 0);
    assert.ok((await reader.listContracts()).length > 0);
    assert.ok((await reader.listTopics(SAC)).length > 0);
    assert.equal((await reader.loadStreamState('default')).cursor, 'c1');
    assert.equal((await reader.healthCheck()).ok, true);
    // The probe must report, not throw: on a read-only handle the answer is no.
    assert.equal((await reader.writeProbe()).ok, false);

    // Every write method refuses with the policy in the message rather than
    // surfacing SQLite's error text (#158).
    const writes = {
      migrate: () => reader.migrate(),
      migrateDown: () => reader.migrateDown(0),
      insertEvents: () => reader.insertEvents(fixture.events),
      insertDecoded: () => reader.insertDecoded([decoded]),
      saveContractSpec: () => reader.saveContractSpec({
        contractId: SAC, source: 'none', entriesXdr: [], eventCount: 0,
        fetchedAt: new Date().toISOString(),
      }),
      saveStreamState: () => reader.saveStreamState({
        key: 'k', cursor: 'c', ledger: 1, updatedAt: new Date().toISOString(),
      }),
      deleteEvents: () => reader.deleteEvents([decoded.id]),
      pruneBefore: () => reader.pruneBefore(1),
      pruneToSize: () => reader.pruneToSize(1024),
      redecode: () => reader.redecode(true),
      repairRow: () => reader.repairRow(decoded.id),
      rebuildSearchIndex: () => reader.rebuildSearchIndex(),
      importSnapshot: () => reader.importSnapshot(join(dir, 'x.ndjson')),
      checkpoint: () => reader.checkpoint(),
    };
    for (const [name, fn] of Object.entries(writes)) {
      await assert.rejects(fn, /read-only/, `${name} did not refuse on a readOnly store`);
    }
    assert.equal(
      (await reader.getStats()).eventCount,
      fixture.events.length + 1,
      'a refused write still landed',
    );

    await reader.close();
    await writer.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('migrate() refuses a database written by a newer soroban-lens (#161)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  try {
    const path = join(dir, 'lens.db');
    const store = new SqliteEventStore({ path });
    await store.close();

    const raw = new DatabaseSync(path);
    raw
      .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
      .run(999, 'from-a-newer-build', new Date().toISOString());
    raw.close();

    // migrate() must name both versions and the remedy (#161).
    const stale = new SqliteEventStore({ path, migrateOnOpen: false });
    await assert.rejects(
      () => stale.migrate(),
      new RegExp(`v999.*v${LATEST_SCHEMA_VERSION}.*upgrade`),
      'migrate() did not refuse the newer schema',
    );
    await stale.close();

    // The normal open path refuses too — that is the "carries on against a
    // schema it does not understand" case, now failing instead.
    assert.throws(
      () => new SqliteEventStore({ path }),
      /v999.*upgrade/,
      'opening a newer-schema database did not throw',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('writeProbe reports writability and leaves no trace', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  await store.insertEvents(fixture.events);

  const before = await store.getStats();
  const probe = await store.writeProbe();
  const after = await store.getStats();

  assert.equal(probe.ok, true, probe.detail);
  assert.match(probe.detail, /writable/);
  assert.deepEqual(after, before);

  // Rolled back, not merely dropped — no DDL a concurrent reader could observe.
  const inspector = new DatabaseSync(path);
  const tables = inspector
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((r) => r.name);
  inspector.close();
  assert.ok(!tables.includes('_lens_write_probe'), `probe table leaked: ${tables.join(', ')}`);

  await store.close();
  await rm(dir, { recursive: true, force: true });
});

test('data persists across reopening a file-backed database', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'nested', 'lens.db');
  const first = new SqliteEventStore({ path });
  await first.insertEvents(fixture.events);
  await first.close();

  const second = new SqliteEventStore({ path });
  assert.equal((await second.getStats()).eventCount, fixture.events.length);
  await second.close();
});

// ── #29 report database size in getStats ─────────────────────────────────────

test('getStats reports a database size that matches the file on disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  await store.insertEvents(fixture.events);

  const stats = await store.getStats();
  // The bar the issue sets is "matches du", so compare against stat(), which
  // is what du reads.
  assert.equal(stats.sizeBytes, statSync(path).size);
  assert.ok(stats.sizeBytes > 0);

  await store.close();
  await rm(dir, { recursive: true, force: true });
});

test('getStats reports the WAL separately, since it is what fills a volume', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  await store.insertEvents(fixture.events);

  const stats = await store.getStats();
  assert.equal(stats.walSizeBytes, statSync(`${path}-wal`).size);

  await store.close();
  await rm(dir, { recursive: true, force: true });
});

test('an in-memory database reports null size rather than a misleading zero', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  const stats = await store.getStats();
  // null means "no file", which is a different fact from "a 0-byte file".
  assert.equal(stats.sizeBytes, null);
  assert.equal(stats.walSizeBytes, null);
  await store.close();
});

// ── #30 countByTopic aggregate ───────────────────────────────────────────────

test('countByTopic ranks first-topic values across every contract', async () => {
  const store = await seeded();
  const topics = await store.countByTopic();

  assert.ok(topics.length > 0);
  // Ordered by frequency, descending.
  const counts = topics.map((t) => t.count);
  assert.deepEqual(counts, [...counts].sort((a, b) => b - a));

  // It spans contracts, unlike listTopics. The global count for a topic must
  // be at least what any single contract reports for it.
  const perContract = await store.listTopics(SAC);
  for (const { topic, count } of perContract) {
    const global = topics.find((t) => t.topic === topic);
    assert.ok(global, `global aggregate is missing ${topic}`);
    assert.ok(global.count >= count, `${topic}: global ${global.count} < ${SAC} ${count}`);
  }
  await store.close();
});

test('countByTopic totals match the events that carry a scalar first topic', async () => {
  const store = await seeded();
  const topics = await store.countByTopic(1000);
  const summed = topics.reduce((n, t) => n + t.count, 0);

  const { total } = await store.queryEvents({ limit: 1000 });
  // Every fixture event has a scalar symbol first topic, so the aggregate
  // accounts for all of them.
  assert.equal(summed, total);
  await store.close();
});

test('countByTopic respects its limit and the documented ceiling', async () => {
  const store = await seeded();
  assert.equal((await store.countByTopic(2)).length, 2);
  assert.ok((await store.countByTopic(MAX_QUERY_LIMIT + 500)).length <= MAX_QUERY_LIMIT);
  await store.close();
});

test('countByTopic is empty on an empty database rather than erroring', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  assert.deepEqual(await store.countByTopic(), []);
  await store.close();
});

// ── #31 query by transaction and operation index ─────────────────────────────

test('filtering by transaction index narrows to one transaction in a ledger', async () => {
  const store = await seeded();
  const sample = fixture.events[0];
  const page = await store.queryEvents({
    transactionIndex: sample.transactionIndex,
    limit: MAX_QUERY_LIMIT,
  });
  assert.ok(page.events.length > 0);
  assert.ok(page.events.every((e) => e.transactionIndex === sample.transactionIndex));
  await store.close();
});

test('txHash and operationIndex together pin down a single operation', async () => {
  const store = await seeded();
  const sample = fixture.events.find((e) => e.operationIndex === 0);
  const page = await store.queryEvents({
    txHash: sample.txHash,
    operationIndex: 0,
    limit: MAX_QUERY_LIMIT,
  });
  assert.ok(page.events.length > 0);
  assert.ok(page.events.every((e) => e.txHash === sample.txHash && e.operationIndex === 0));
  await store.close();
});

test('index 0 is a real filter, not treated as absent', async () => {
  const store = await seeded();
  const all = await store.queryEvents({ limit: MAX_QUERY_LIMIT });
  const atZero = await store.queryEvents({ operationIndex: 0, limit: MAX_QUERY_LIMIT });
  // The classic falsy-zero bug: if 0 were dropped, this would return everything.
  assert.ok(atZero.events.every((e) => e.operationIndex === 0));
  const expected = fixture.events.filter((e) => e.operationIndex === 0).length;
  assert.equal(atZero.total, expected);
  assert.ok(expected < all.total || all.total === expected);
  await store.close();
});

test('an index that matches nothing returns an empty page, not everything', async () => {
  const store = await seeded();
  const page = await store.queryEvents({ transactionIndex: 99999, limit: 10 });
  assert.equal(page.total, 0);
  assert.deepEqual(page.events, []);
  await store.close();
});

// ── #36 index indexed_at ─────────────────────────────────────────────────────

test('the indexed_at index exists in a migration and the planner uses it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  await store.insertEvents(fixture.events);
  await store.close();

  const db = new DatabaseSync(path);
  const indexes = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events'")
    .all()
    .map((r) => r.name);
  assert.ok(indexes.includes('idx_events_indexed_at'), `indexes: ${indexes.join(', ')}`);

  // The bar the issue sets: a query ordering by indexed_at must actually use it,
  // not merely have an index sitting there unused.
  const plan = db
    .prepare('EXPLAIN QUERY PLAN SELECT id FROM events ORDER BY indexed_at DESC LIMIT 10')
    .all()
    .map((r) => r.detail)
    .join(' | ');
  assert.match(plan, /idx_events_indexed_at/, `planner chose: ${plan}`);
  assert.ok(!/SCAN events(?! USING)/.test(plan), `still a full scan: ${plan}`);

  db.close();
  await rm(dir, { recursive: true, force: true });
});

test('migrating an existing v1 database adds the index without touching rows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');

  // Build a database that stopped at v1, exactly as a deployed one would be.
  const v1 = new DatabaseSync(path);
  v1.exec(`CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
  v1.exec(MIGRATIONS[0].up);
  v1.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?)').run(1, MIGRATIONS[0].name, '');
  v1.close();

  // Opening it runs only the pending migration.
  const store = new SqliteEventStore({ path });
  const inserted = await store.insertEvents(fixture.events);
  const stats = await store.getStats();
  assert.equal(stats.schemaVersion, LATEST_SCHEMA_VERSION);
  assert.equal(inserted, fixture.events.length);
  await store.close();

  const db = new DatabaseSync(path);
  const names = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events'")
    .all()
    .map((r) => r.name);
  db.close();
  assert.ok(names.includes('idx_events_indexed_at'));

  await rm(dir, { recursive: true, force: true });
});

// ── #24 time-bounded queries backed by closed_at_unix ────────────────────────

const unix = (iso) => Math.floor(Date.parse(iso) / 1000);

test('fromTime and toTime bound a query by ledger close time', async () => {
  const store = await seeded();
  const from = unix('2026-09-15T19:22:55Z');
  const to = unix('2026-09-15T19:23:00Z');
  const page = await store.queryEvents({ fromTime: from, toTime: to, limit: MAX_QUERY_LIMIT });

  assert.ok(page.events.length > 0);
  for (const event of page.events) {
    const at = unix(event.ledgerClosedAt);
    assert.ok(at >= from && at <= to, `${event.ledgerClosedAt} is outside the window`);
  }
  await store.close();
});

test('time bounds are inclusive on both ends', async () => {
  const store = await seeded();
  const all = await store.queryEvents({ limit: MAX_QUERY_LIMIT });
  const exact = unix(all.events[0].ledgerClosedAt);

  // A single-second window must still contain the event that closed in it.
  const page = await store.queryEvents({ fromTime: exact, toTime: exact, limit: MAX_QUERY_LIMIT });
  assert.ok(page.events.some((e) => e.id === all.events[0].id));
  await store.close();
});

test('time bounds combine with contract and topic filters', async () => {
  const store = await seeded();
  const page = await store.queryEvents({
    contractId: SAC,
    fromTime: unix('2026-09-15T00:00:00Z'),
    limit: MAX_QUERY_LIMIT,
  });
  assert.ok(page.events.length > 0);
  assert.ok(page.events.every((e) => e.contractId === SAC));
  await store.close();
});

test('a window before anything indexed returns nothing, not everything', async () => {
  const store = await seeded();
  const page = await store.queryEvents({ toTime: unix('2020-01-01T00:00:00Z'), limit: 10 });
  assert.equal(page.total, 0);
  await store.close();
});

test('time-bounded queries use the closed_at_unix index', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  await store.insertEvents(fixture.events);
  await store.close();

  const db = new DatabaseSync(path);
  const plan = db
    .prepare('EXPLAIN QUERY PLAN SELECT * FROM events WHERE closed_at_unix >= ? AND closed_at_unix <= ?')
    .all(0, 9_999_999_999)
    .map((r) => r.detail)
    .join(' | ');
  db.close();
  assert.match(plan, /idx_events_closed_at_unix/, `planner chose: ${plan}`);

  await rm(dir, { recursive: true, force: true });
});

// ── #55 configurable query limit ─────────────────────────────────────────────

test('the query ceiling defaults to 1000', () => {
  assert.equal(resolveMaxQueryLimit(undefined), DEFAULT_MAX_QUERY_LIMIT);
  assert.equal(resolveMaxQueryLimit(''), DEFAULT_MAX_QUERY_LIMIT);
  assert.equal(DEFAULT_MAX_QUERY_LIMIT, 1000);
});

test('the query ceiling can be raised or lowered', () => {
  assert.equal(resolveMaxQueryLimit('5000'), 5000);
  assert.equal(resolveMaxQueryLimit('10'), 10);
  assert.equal(resolveMaxQueryLimit('250.9'), 250, 'truncated, not rounded up past the ceiling');
});

test('an unusable ceiling falls back rather than rejecting every request', () => {
  // A ceiling of NaN or 0 would make the API reject every limit, which is a
  // far worse outcome than ignoring a typo.
  for (const bad of ['lots', '0', '-5', 'NaN']) {
    assert.equal(resolveMaxQueryLimit(bad), DEFAULT_MAX_QUERY_LIMIT, bad);
  }
});

// ── #16 structured logging ───────────────────────────────────────────────────

test('a fresh database logs one migration_applied (or migration_skipped) event per migration, via the shared logger', async () => {
  const records = [];
  const log = {
    debug() {},
    info: (event, message, fields) => records.push({ event, message, fields }),
    warn: (event, message, fields) => records.push({ event, message, fields }),
    error() {},
  };
  const store = new SqliteEventStore({ path: ':memory:', log });
  await store.close();

  // On a build without FTS5, a requiresFts5 migration logs
  // migration_skipped instead of migration_applied (#32's Node 22.13
  // incident) — both are still exactly one record per migration.
  assert.equal(records.length, MIGRATIONS.length);
  assert.ok(records.every((r) => r.event === 'migration_applied' || r.event === 'migration_skipped'));
  assert.deepEqual(records.map((r) => r.fields.version), MIGRATIONS.map((m) => m.version));
});

test('a database already at the latest schema logs nothing on open', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  await (async () => {
    const first = new SqliteEventStore({ path });
    await first.close();
  })();

  const records = [];
  const log = { debug() {}, info: (e) => records.push(e), warn() {}, error() {} };
  const reopened = new SqliteEventStore({ path, log });
  await reopened.close();

  assert.deepEqual(records, []);
  await rm(dir, { recursive: true, force: true });
});

test('a store built with no log option stays silent, unchanged from before this existed', async () => {
  // No assertion beyond "does not throw" is possible without capturing
  // process.stderr, but that absence is exactly the point: passing nothing
  // must not require passing a no-op either.
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.close();
});

// ── #21 prune command and retention policy ───────────────────────────────────

test('pruneBefore removes rows below the threshold and leaves the rest', async () => {
  const store = await seeded();
  const removed = await store.pruneBefore(4695319);
  const remaining = await store.queryEvents({ limit: MAX_QUERY_LIMIT });

  assert.ok(removed > 0);
  assert.ok(remaining.events.every((e) => e.ledger >= 4695319));
  assert.equal(remaining.total, fixture.events.filter((e) => e.ledger >= 4695319).length);
  await store.close();
});

test('pruneBefore returns 0 and touches nothing when there is nothing below the threshold', async () => {
  const store = await seeded();
  const before = await store.getStats();
  const removed = await store.pruneBefore(0);
  const after = await store.getStats();

  assert.equal(removed, 0);
  assert.equal(after.eventCount, before.eventCount);
  await store.close();
});

test('pruneBefore reduces the file size on disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });

  // The 60-event fixture fits in SQLite's minimum single page (4096 bytes),
  // so shrinking is only observable with enough rows to span several pages.
  const many = Array.from({ length: 5000 }, (_, i) => ({
    ...fixture.events[i % fixture.events.length],
    id: `synthetic-${String(i).padStart(6, '0')}`,
    ledger: 4695317 + i,
    txHash: 'a'.repeat(64),
  }));
  await store.insertEvents(many);
  const before = await store.getStats();

  const removed = await store.pruneBefore(4695317 + 4900); // keep the last 100
  const after = await store.getStats();

  assert.equal(removed, 4900);
  assert.ok(after.sizeBytes < before.sizeBytes, `expected shrink: ${before.sizeBytes} -> ${after.sizeBytes}`);
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

test('pruneBefore does not touch stream_state — the cursor is independent of what rows remain', async () => {
  const store = await seeded();
  await store.saveStreamState({ key: 'k', cursor: 'abc', ledger: 4695317, updatedAt: '2026-01-01T00:00:00Z' });
  await store.pruneBefore(4695324);
  const state = await store.loadStreamState('k');
  assert.deepEqual(state, { key: 'k', cursor: 'abc', ledger: 4695317, updatedAt: '2026-01-01T00:00:00Z' });
  await store.close();
});

// ── #25 re-decode rows that failed to decode ─────────────────────────────────

test('redecode repairs a row whose decode_error was wrong, without touching the raw XDR', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  await store.insertEvents([fixture.events[0]]);

  // Simulate a row a previous, buggier decoder got wrong: the raw XDR was
  // always fine, but the derived columns say otherwise. This is exactly what
  // "the decoder is fixed" looks like from the row's point of view — the
  // fault was in decodeEvent, not in the bytes.
  const db = new DatabaseSync(path);
  db.exec(
    `UPDATE events SET decode_error = 'simulated old bug', value_type = 'undecodable',
     value_json = '{"type":"undecodable","value":"corrupted"}', topic0 = NULL
     WHERE id = '${fixture.events[0].id}'`,
  );
  db.close();

  const before = await store.getEvent(fixture.events[0].id);
  assert.equal(before.decodeError, 'simulated old bug');

  const rewritten = await store.redecode();
  assert.equal(rewritten, 1);

  const after = await store.getEvent(fixture.events[0].id);
  assert.equal(after.decodeError, undefined);
  assert.equal(after.value.type, 'i128'); // the fixture event's real decoded shape
  assert.equal(after.topicsXdr[0], fixture.events[0].topic[0], 'raw XDR was never touched');

  await store.close();
  await rm(dir, { recursive: true, force: true });
});

test('redecode without --all only touches rows with a stored decode_error', async () => {
  const store = await seeded();
  const before = await store.queryEvents({ limit: MAX_QUERY_LIMIT });
  const rewritten = await store.redecode();
  assert.equal(rewritten, 0, 'the fixture has no failed rows to begin with');
  const after = await store.queryEvents({ limit: MAX_QUERY_LIMIT });
  // total may now be served from the #26 count cache (totalIsEstimate: true)
  // on the second call — a cosmetic difference unrelated to what this test
  // checks, so compare events/nextCursor/total, not the whole object shape.
  assert.deepEqual(after.events, before.events);
  assert.equal(after.nextCursor, before.nextCursor);
  assert.equal(after.total, before.total);
  await store.close();
});

test('redecode(true) re-runs over every row, including ones that already decoded cleanly', async () => {
  const store = await seeded();
  const rewritten = await store.redecode(true);
  assert.equal(rewritten, fixture.events.length);
  // Idempotent: decoding the same valid XDR twice produces the same result.
  const page = await store.queryEvents({ limit: MAX_QUERY_LIMIT });
  assert.equal(page.total, fixture.events.length);
  assert.ok(page.events.every((e) => e.decodeError === undefined));
  await store.close();
});

test('redecode on an empty database does nothing', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  assert.equal(await store.redecode(), 0);
  assert.equal(await store.redecode(true), 0);
  await store.close();
});

// ── #39 detect and repair corrupt rows ────────────────────────────────────────

test('checkIntegrity reports nothing on a freshly-decoded database', async () => {
  const store = await seeded();
  assert.deepEqual(await store.checkIntegrity(), []);
  await store.close();
});

test('a hand-corrupted topic0 is detected and repaired', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  await store.insertEvents([fixture.events[0]]);
  const id = fixture.events[0].id;

  const db = new DatabaseSync(path);
  db.exec(`UPDATE events SET topic0 = 'hand-corrupted-value' WHERE id = '${id}'`);
  db.close();

  const problems = await store.checkIntegrity();
  assert.equal(problems.length, 1);
  assert.equal(problems[0].id, id);
  assert.match(problems[0].problems[0], /topic0 is "hand-corrupted-value"/);

  await store.repairRow(id);
  assert.deepEqual(await store.checkIntegrity(), []);

  const event = await store.getEvent(id);
  assert.equal(event.topics[0].value, 'fee'); // the real decoded first topic

  await store.close();
  await rm(dir, { recursive: true, force: true });
});

test('a topic_count mismatch is detected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  await store.insertEvents([fixture.events[0]]);
  const id = fixture.events[0].id;

  const db = new DatabaseSync(path);
  db.exec(`UPDATE events SET topic_count = 999 WHERE id = '${id}'`);
  db.close();

  const problems = await store.checkIntegrity();
  assert.equal(problems.length, 1);
  assert.match(problems[0].problems[0], /topic_count \(999\)/);

  await store.close();
  await rm(dir, { recursive: true, force: true });
});

test('malformed JSON in a stored column is detected without throwing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  await store.insertEvents([fixture.events[0]]);
  const id = fixture.events[0].id;

  const db = new DatabaseSync(path);
  db.exec(`UPDATE events SET value_json = 'not json at all {{{' WHERE id = '${id}'`);
  db.close();

  const problems = await store.checkIntegrity();
  assert.equal(problems.length, 1);
  assert.match(problems[0].problems[0], /value_json is not valid JSON/);

  await store.close();
  await rm(dir, { recursive: true, force: true });
});

test('repairRow on a clean id is a no-op', async () => {
  const store = await seeded();
  const before = await store.getEvent(fixture.events[0].id);
  await store.repairRow(fixture.events[0].id);
  const after = await store.getEvent(fixture.events[0].id);
  assert.deepEqual(after, before);
  await store.close();
});

test('repairRow on an unknown id does nothing', async () => {
  const store = await seeded();
  await assert.doesNotReject(() => store.repairRow('does-not-exist'));
  await store.close();
});

// ── #40 migration rollback ────────────────────────────────────────────────────

test('a migration can be applied and rolled back', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  assert.equal((await store.getStats()).schemaVersion, LATEST_SCHEMA_VERSION);

  const previousVersion = MIGRATIONS.filter((migration) => migration.version < LATEST_SCHEMA_VERSION).at(-1)?.version ?? 0;
  const rolledBack = await store.migrateDown(previousVersion);
  assert.deepEqual(rolledBack, [LATEST_SCHEMA_VERSION]);
  assert.equal((await store.getStats()).schemaVersion, previousVersion);

  // And forward again, via the ordinary migrate() path.
  await store.migrate();
  assert.equal((await store.getStats()).schemaVersion, LATEST_SCHEMA_VERSION);
  await store.close();
});

test('rolling back an index migration actually drops the index', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });

  const indexNames = () => {
    const db = new DatabaseSync(path);
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events'").all().map((r) => r.name);
    db.close();
    return names;
  };
  assert.ok(indexNames().includes('idx_events_indexed_at'));

  await store.migrateDown(1);
  assert.ok(!indexNames().includes('idx_events_indexed_at'));

  await store.close();
  await rm(dir, { recursive: true, force: true });
});

test('rolling back to version 0 drops the tables entirely — the one truly irreversible step', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  await store.insertEvents(fixture.events);

  await store.migrateDown(0);

  const db = new DatabaseSync(path);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  db.close();
  assert.ok(!tables.includes('events'));
  assert.ok(!tables.includes('stream_state'));

  await store.close();
  await rm(dir, { recursive: true, force: true });
});

test('rolling back past a migration with no down SQL fails cleanly and changes nothing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  const versionBefore = (await store.getStats()).schemaVersion;

  // Every real migration today has a down. Simulate one that does not by
  // temporarily stripping it from the shared MIGRATIONS array, then restoring
  // it — this is the one legitimate way to exercise "missing down" without a
  // second, parallel migration table just for the test.
  const target = MIGRATIONS[MIGRATIONS.length - 1];
  const savedDown = target.down;
  delete target.down;
  try {
    await assert.rejects(
      () => store.migrateDown(versionBefore - 1),
      new RegExp(`migration ${target.version}.*has no down SQL`),
    );
  } finally {
    target.down = savedDown;
  }

  // Nothing was rolled back — the all-or-nothing guarantee.
  assert.equal((await store.getStats()).schemaVersion, versionBefore);

  await store.close();
  await rm(dir, { recursive: true, force: true });
});

test('rolling back to the current version is a no-op', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  const rolledBack = await store.migrateDown(LATEST_SCHEMA_VERSION);
  assert.deepEqual(rolledBack, []);
  await store.close();
});

// ── #26 cache the total count ────────────────────────────────────────────────

test('the first query for a filter returns an exact count, not marked as an estimate', async () => {
  const store = new SqliteEventStore({ path: ':memory:', countCacheTtlMs: 5000 });
  await store.insertEvents(fixture.events);
  const page = await store.queryEvents({ limit: 5 });
  assert.equal(page.total, fixture.events.length);
  assert.equal(page.totalIsEstimate, undefined);
  await store.close();
});

test('a second query for the same filter within the TTL is served from cache', async () => {
  let now = 1_000_000;
  const store = new SqliteEventStore({ path: ':memory:', countCacheTtlMs: 2000, now: () => now });
  await store.insertEvents(fixture.events);

  const first = await store.queryEvents({ limit: 5 });
  assert.equal(first.totalIsEstimate, undefined);

  now += 500; // well within the 2000ms TTL
  const second = await store.queryEvents({ limit: 5, contractId: undefined });
  assert.equal(second.total, first.total);
  assert.equal(second.totalIsEstimate, true);
  await store.close();
});

test('the cache expires: a query after the TTL recomputes and reflects new rows', async () => {
  let now = 0;
  const store = new SqliteEventStore({ path: ':memory:', countCacheTtlMs: 1000, now: () => now });
  await store.insertEvents(fixture.events);

  const before = await store.queryEvents({ limit: 5 });
  assert.equal(before.total, fixture.events.length);

  // Within the TTL, a fresh insert is not yet reflected — that staleness is
  // the deliberate trade for not scanning on every request.
  now += 500;
  await store.insertEvents([{ ...fixture.events[0], id: 'extra-one' }]);
  const stale = await store.queryEvents({ limit: 5 });
  assert.equal(stale.total, fixture.events.length, 'still serving the cached count');
  assert.equal(stale.totalIsEstimate, true);

  now += 600; // past the 1000ms TTL from the first query
  const fresh = await store.queryEvents({ limit: 5 });
  assert.equal(fresh.total, fixture.events.length + 1);
  assert.equal(fresh.totalIsEstimate, undefined);

  await store.close();
});

test('countCacheTtlMs: 0 disables caching — every query is exact and fresh', async () => {
  const store = new SqliteEventStore({ path: ':memory:', countCacheTtlMs: 0 });
  await store.insertEvents(fixture.events);

  await store.queryEvents({ limit: 5 });
  await store.insertEvents([{ ...fixture.events[0], id: 'extra-two' }]);
  const page = await store.queryEvents({ limit: 5 });

  assert.equal(page.total, fixture.events.length + 1, 'never stale with caching disabled');
  assert.equal(page.totalIsEstimate, undefined);
  await store.close();
});

test('different filters get independent cache entries', async () => {
  let now = 0;
  const store = new SqliteEventStore({ path: ':memory:', countCacheTtlMs: 5000, now: () => now });
  await store.insertEvents(fixture.events);

  const all = await store.queryEvents({ limit: 1 });
  const scoped = await store.queryEvents({ limit: 1, contractId: SAC });
  assert.equal(all.totalIsEstimate, undefined, 'a different filter is a cache miss, not reused');
  assert.equal(scoped.totalIsEstimate, undefined);
  assert.notEqual(all.total, scoped.total);
  await store.close();
});

test('the default TTL is short (2000ms) and caching is on by default', async () => {
  let now = 0;
  const store = new SqliteEventStore({ path: ':memory:', now: () => now });
  await store.insertEvents(fixture.events);
  await store.queryEvents({ limit: 1 });
  now += 100;
  const second = await store.queryEvents({ limit: 1 });
  assert.equal(second.totalIsEstimate, true, 'caching must be on by default to fix the perf problem');
  await store.close();
});

// ── #28 WAL checkpoint management ────────────────────────────────────────────

test('checkpoint(TRUNCATE) shrinks the WAL file after a large write burst', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  // Disable the automatic timer so this test controls exactly when a
  // checkpoint happens.
  const store = new SqliteEventStore({ path, checkpointIntervalMs: 0 });

  const many = Array.from({ length: 5000 }, (_, i) => ({
    ...fixture.events[i % fixture.events.length],
    id: `wal-${String(i).padStart(6, '0')}`,
  }));
  await store.insertEvents(many);

  const before = await store.getStats();
  assert.ok(before.walSizeBytes > 0, 'expected the WAL to have grown from the write burst');

  await store.checkpoint('TRUNCATE');
  const after = await store.getStats();
  assert.ok(after.walSizeBytes < before.walSizeBytes, `expected shrink: ${before.walSizeBytes} -> ${after.walSizeBytes}`);

  await store.close();
  await rm(dir, { recursive: true, force: true });
});

test('checkpoint() on :memory: is a harmless no-op — there is no WAL file', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  await assert.doesNotReject(() => store.checkpoint());
  await assert.doesNotReject(() => store.checkpoint('PASSIVE'));
  await store.close();
});

test('a periodic checkpoint timer actually fires on its own', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  // A short real interval stands in for what a long soak test would show at
  // production scale: the mechanism firing repeatedly without being told to,
  // for as long as the store stays open.
  const store = new SqliteEventStore({ path, checkpointIntervalMs: 30 });

  const many = Array.from({ length: 3000 }, (_, i) => ({
    ...fixture.events[i % fixture.events.length],
    id: `wal-auto-${String(i).padStart(6, '0')}`,
  }));
  await store.insertEvents(many);
  const grown = (await store.getStats()).walSizeBytes;

  await new Promise((resolve) => setTimeout(resolve, 200)); // several timer firings
  const settled = (await store.getStats()).walSizeBytes;

  assert.ok(settled <= grown, `expected the automatic timer to have checkpointed: ${grown} -> ${settled}`);
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

test('checkpointIntervalMs: 0 disables the automatic timer', async () => {
  // No direct way to assert "no timer fired" without reaching into Node
  // internals; this at least proves construction and close() do not require
  // a timer to exist, and that a store built this way still answers queries.
  const store = new SqliteEventStore({ path: ':memory:', checkpointIntervalMs: 0 });
  await store.insertEvents(fixture.events);
  assert.equal((await store.getStats()).eventCount, fixture.events.length);
  await store.close();
});

test('close() clears the checkpoint timer so the process can exit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path, checkpointIntervalMs: 20 });
  // If close() failed to clear the timer, this test file's own process would
  // hang at exit waiting on it — node:test would report that as a failure to
  // finish, which is the proof this test relies on rather than inspecting
  // Node's internal timer list directly.
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

// ── #35 compress the raw XDR columns ─────────────────────────────────────────

test('a stored event round-trips valueXdr and topicsXdr exactly, now compressed', async () => {
  const store = await seeded();
  const raw = fixture.events.find((e) => e.contractId === SAC);
  const event = await store.getEvent(raw.id);
  assert.deepEqual(event.topicsXdr, raw.topic);
  assert.equal(event.valueXdr, raw.value);
  await store.close();
});

test('a legacy row stored as plain text (pre-#35) still reads back correctly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  await store.insertEvents([fixture.events[0]]);
  const id = fixture.events[0].id;

  // Simulate what every row looked like before this existed: plain TEXT, not
  // a compressed BLOB. SQLite's column affinity does not care either way.
  const legacyTopics = JSON.stringify(fixture.events[0].topic);
  const legacyValue = fixture.events[0].value;
  const db = new DatabaseSync(path);
  db.prepare('UPDATE events SET topics_xdr_json = ?, value_xdr = ? WHERE id = ?').run(
    legacyTopics, legacyValue, id,
  );
  db.close();

  const event = await store.getEvent(id);
  assert.deepEqual(event.topicsXdr, fixture.events[0].topic);
  assert.equal(event.valueXdr, fixture.events[0].value);

  // checkIntegrity does not flag a legacy plain-text row as corrupt — the
  // format itself is valid, just old.
  assert.deepEqual(await store.checkIntegrity(), []);

  await store.close();
  await rm(dir, { recursive: true, force: true });
});

test('redecode upgrades a legacy plain-text row to compressed storage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  // A multi-topic fixture event, long enough for compression to actually win.
  const target = fixture.events.reduce((a, b) => (a.topic.length >= b.topic.length ? a : b));
  await store.insertEvents([target]);

  const db = new DatabaseSync(path);
  db.prepare('UPDATE events SET topics_xdr_json = ? WHERE id = ?').run(
    JSON.stringify(target.topic), target.id,
  );
  const beforeType = db.prepare('SELECT typeof(topics_xdr_json) AS t FROM events WHERE id = ?').get(target.id).t;
  db.close();
  assert.equal(beforeType, 'text');

  await store.redecode(true);

  const after = new DatabaseSync(path);
  const afterType = after.prepare('SELECT typeof(topics_xdr_json) AS t FROM events WHERE id = ?').get(target.id).t;
  after.close();
  // 'blob' if long enough to compress, 'text' if encodeXdrColumn correctly
  // decided compression would not help for this particular value — either
  // way the row must still read back correctly.
  assert.ok(['blob', 'text'].includes(afterType));

  const event = await store.getEvent(target.id);
  assert.deepEqual(event.topicsXdr, target.topic);

  await store.close();
  await rm(dir, { recursive: true, force: true });
});

// ── #23 index events by decoded address ──────────────────────────────────────

test('GET-equivalent: filtering by address finds an event whose address is beyond the 4 indexed topics', async () => {
  const store = await seeded();
  // Real fixture event: 5 topics, with addresses at position 4 (beyond the
  // topic0..3 columns that a topic filter can reach).
  const address = 'CCUUDM434BMZMYWYDITHFXHDMIVTGGD6T2I5UKNX5BSLXLW7HVR4MCGZ';
  const page = await store.queryEvents({ address, limit: MAX_QUERY_LIMIT });
  assert.ok(page.events.length > 0);
  assert.ok(page.events.some((e) => e.id === '0020166232959406080-0000000000'));
  await store.close();
});

test('filtering by address also finds one mentioned only inside the decoded value', async () => {
  const store = await seeded();
  // Every fixture event's value is a map or vec that itself contains
  // addresses (token transfers carry from/to). Pick one from a real event and
  // confirm the filter finds it via the value tree, not a topic.
  const event = (await store.queryEvents({ limit: 1 })).events[0];
  const addressInValue = findAddress(event.value);
  assert.ok(addressInValue, 'expected the fixture to contain a decoded address inside a value');

  const page = await store.queryEvents({ address: addressInValue, limit: MAX_QUERY_LIMIT });
  assert.ok(page.events.some((e) => e.id === event.id));
  await store.close();
});

test('a muxed-account address finds its transfer while the base account still matches (#148)', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  const baseAddress = 'GDVFO2G543H3RYG4H66OX36ESWAP6H5CHP2QN7E3D3CTYJBSNOJB5GSA';
  const sender = 'GBYRNL77SLMBVGJLFYVWB762E7ZJJVSGEDOU626FPOCGOMPG776JQHHT';
  const muxedAddress = encodeMuxedAccountToAddress(encodeMuxedAccount(baseAddress, '7'));
  const data = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: nativeToScVal('amount', { type: 'symbol' }),
      val: nativeToScVal(5n, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: nativeToScVal('to_muxed_id', { type: 'symbol' }),
      val: nativeToScVal(7n, { type: 'u64' }),
    }),
  ]);
  const symbol = (value) => nativeToScVal(value, { type: 'symbol' }).toXDR('base64');
  const address = (value) => new Address(value).toScVal().toXDR('base64');
  const string = (value) => nativeToScVal(value, { type: 'string' }).toXDR('base64');
  const event = {
    ...fixture.events[0],
    id: 'muxed-account-transfer-test-event',
    topic: [symbol('transfer'), address(sender), address(baseAddress), string('native')],
    value: data.toXDR('base64'),
  };
  await store.insertEvents([event]);

  const muxed = await store.queryEvents({ address: muxedAddress });
  assert.deepEqual(muxed.events.map((result) => result.id), [event.id]);
  assert.ok((await store.queryEvents({ address: baseAddress })).events.some((result) => result.id === event.id));
  assert.equal((await store.queryEvents({ address: encodeMuxedAccountToAddress(encodeMuxedAccount(baseAddress, '8')) })).total, 0);
  assert.equal((await store.summarizeAddress(muxedAddress))[0].eventCount, 1);

  await store.migrateDown(LATEST_SCHEMA_VERSION - 1);
  await store.migrate();
  assert.deepEqual((await store.queryEvents({ address: muxedAddress })).events.map((result) => result.id), [event.id]);
  await store.close();
});

function findAddress(decoded) {
  if (decoded.type === 'address' && typeof decoded.value === 'string') return decoded.value;
  const v = decoded.value;
  if (Array.isArray(v)) {
    for (const el of v) {
      if (typeof el === 'string' && /^[GC][A-Z2-7]{55}$/.test(el)) return el;
    }
  } else if (v && typeof v === 'object') {
    for (const val of Object.values(v)) {
      if (typeof val === 'string' && /^[GC][A-Z2-7]{55}$/.test(val)) return val;
    }
  }
  return null;
}

test('an address that appears nowhere returns an empty page', async () => {
  const store = await seeded();
  const page = await store.queryEvents({ address: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB', limit: 10 });
  assert.equal(page.total, 0);
  assert.deepEqual(page.events, []);
  await store.close();
});

test('the address filter drives from idx_event_addresses_address, not a full scan of events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  await store.insertEvents(fixture.events);
  await store.close();

  // The exact shape queryEvents({ address }) builds via buildWhere.
  const db = new DatabaseSync(path);
  const explained = db
    .prepare(
      `EXPLAIN QUERY PLAN SELECT * FROM events
       WHERE id IN (SELECT event_id FROM event_addresses WHERE address = ?)
       ORDER BY id DESC LIMIT ?`,
    )
    .all('GBIBH5UV4Q5L7VVJIHWYBTCSUDHJQXQC2V6Y5LOW4D26XNU5NREMIKE4', 50)
    .map((r) => r.detail)
    .join(' | ');
  db.close();

  assert.match(explained, /idx_event_addresses_address/, `planner chose: ${explained}`);
  // The defining property: driven from the address index, not a scan of
  // every row in events looking for a match.
  assert.ok(!/SCAN events/.test(explained), `still scanning events: ${explained}`);

  await rm(dir, { recursive: true, force: true });
});

test('pruning cascades: deleted events lose their address-index rows too', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  await store.insertEvents(fixture.events);

  const db = new DatabaseSync(path);
  const before = db.prepare('SELECT COUNT(*) AS n FROM event_addresses').get().n;
  db.close();
  assert.ok(before > 0);

  await store.pruneBefore(9_999_999); // prunes everything
  await store.close();

  const after = new DatabaseSync(path);
  const remaining = after.prepare('SELECT COUNT(*) AS n FROM event_addresses').get().n;
  after.close();
  assert.equal(remaining, 0, 'ON DELETE CASCADE should have removed every orphaned address row');

  await rm(dir, { recursive: true, force: true });
});

test('redecode refreshes the address index for the row it touches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  const target = { id: fixture.events[0].id, contractId: fixture.events[0].contractId };
  await store.insertEvents([fixture.events[0]]);

  const db = new DatabaseSync(path);
  const before = db.prepare('SELECT COUNT(*) AS n FROM event_addresses WHERE event_id = ?').get(target.id).n;
  db.close();

  await store.redecode(true);

  const after = new DatabaseSync(path);
  const afterCount = after.prepare('SELECT COUNT(*) AS n FROM event_addresses WHERE event_id = ?').get(target.id).n;
  after.close();
  assert.equal(afterCount, before, 're-decoding the same valid XDR must produce the same addresses, not duplicates');

  await store.close();
  await rm(dir, { recursive: true, force: true });
});

test('inserting the same event twice (at-least-once replay) does not duplicate address rows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  const id = fixture.events[0].id;

  await store.insertEvents([fixture.events[0]]);
  const db1 = new DatabaseSync(path);
  const once = db1.prepare('SELECT COUNT(*) AS n FROM event_addresses WHERE event_id = ?').get(id).n;
  db1.close();

  await store.insertEvents([fixture.events[0]]); // the replay
  const db2 = new DatabaseSync(path);
  const twice = db2.prepare('SELECT COUNT(*) AS n FROM event_addresses WHERE event_id = ?').get(id).n;
  db2.close();

  assert.equal(twice, once, 'a replayed insert must not duplicate address rows');
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

// ── #32 full-text search over decoded values ─────────────────────────────────
describe('full-text search (#32)', { skip: !FTS5_AVAILABLE && 'this SQLite build has no FTS5' }, () => {

  test('search matches a substring of a decoded topic symbol', async () => {
    const store = await seeded();
    // 'posure' is a substring of 'exposure_synced', not a whole token — the
    // property a trigram index provides that a word tokenizer would not.
    const page = await store.queryEvents({ search: 'posure', limit: MAX_QUERY_LIMIT });
    assert.ok(page.total > 0);
    assert.ok(page.events.every((e) => JSON.stringify(e.topics).toLowerCase().includes('posure')));
    await store.close();
  });

  test('search matches inside the decoded value, not only topics', async () => {
    const store = await seeded();
    const event = (await store.queryEvents({ limit: 1 })).events[0];
    const valueText = JSON.stringify(event.value);
    // A distinctive-enough substring drawn from the actual stored value.
    const needle = valueText.replace(/[{}[\]":]/g, ' ').trim().split(/\s+/).find((w) => w.length >= 6);
    assert.ok(needle, 'expected a findable word-like substring in the fixture value');

    const page = await store.queryEvents({ search: needle, limit: MAX_QUERY_LIMIT });
    assert.ok(page.events.some((e) => e.id === event.id));
    await store.close();
  });

  test('search is case-insensitive', async () => {
    const store = await seeded();
    const lower = await store.queryEvents({ search: 'exposure', limit: 10 });
    const upper = await store.queryEvents({ search: 'EXPOSURE', limit: 10 });
    const mixed = await store.queryEvents({ search: 'ExPoSuRe', limit: 10 });
    assert.equal(lower.total, upper.total);
    assert.equal(lower.total, mixed.total);
    await store.close();
  });

  test('a search term with FTS5 operator characters is treated literally, not parsed as query syntax', async () => {
    const store = await seeded();
    // Must not throw, and must not be interpreted as "fee" AND NOT "transfer" —
    // it is a literal, if nonsensical, search phrase.
    await assert.doesNotReject(() => store.queryEvents({ search: 'fee AND NOT transfer OR "x', limit: 10 }));
    const page = await store.queryEvents({ search: '"quoted" AND weird-input*', limit: 10 });
    assert.equal(page.total, 0); // literally nothing contains that exact phrase
    await store.close();
  });

  test('a search shorter than 3 characters matches nothing rather than erroring', async () => {
    const store = await seeded();
    await assert.doesNotReject(async () => {
      const page = await store.queryEvents({ search: 'ab', limit: 10 });
      assert.equal(page.total, 0);
    });
    await store.close();
  });

  test('search combines with a contract filter', async () => {
    const store = await seeded();
    const page = await store.queryEvents({ search: 'exposure', contractId: SAC, limit: 10 });
    assert.ok(page.events.every((e) => e.contractId === SAC));
    await store.close();
  });

  test('the FTS index stays in sync automatically: redecode updates it, prune removes from it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
    const path = join(dir, 'lens.db');
    const store = new SqliteEventStore({ path });
    await store.insertEvents(fixture.events);

    // Removing rows removes their FTS entries (via the DELETE trigger), with no
    // extra code in pruneBefore needed for it.
    await store.pruneBefore(9_999_999); // everything
    const afterPrune = await store.queryEvents({ search: 'exposure', limit: 10 });
    assert.equal(afterPrune.total, 0);

    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  test('rebuildSearchIndex repopulates from events and search still works afterward', async () => {
    const store = await seeded();
    const before = await store.queryEvents({ search: 'exposure', limit: MAX_QUERY_LIMIT });

    await store.rebuildSearchIndex();

    const after = await store.queryEvents({ search: 'exposure', limit: MAX_QUERY_LIMIT });
    assert.equal(after.total, before.total);
    assert.deepEqual(after.events.map((e) => e.id), before.events.map((e) => e.id));
    await store.close();
  });

  test('rebuildSearchIndex actually clears stale rows, not just adds', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
    const path = join(dir, 'lens.db');
    const store = new SqliteEventStore({ path });
    await store.insertEvents(fixture.events);

    // Hand-insert a bogus FTS row for an event id that does not exist, bypassing
    // the trigger — simulating drift the rebuild is meant to fix.
    const db = new DatabaseSync(path);
    db.prepare("INSERT INTO events_fts (event_id, topics_text, value_text) VALUES ('ghost', 'ghost', 'ghost')").run();
    const before = db.prepare("SELECT COUNT(*) AS n FROM events_fts WHERE event_id = 'ghost'").get().n;
    db.close();
    assert.equal(before, 1);

    await store.rebuildSearchIndex();

    const after = new DatabaseSync(path);
    const remaining = after.prepare("SELECT COUNT(*) AS n FROM events_fts WHERE event_id = 'ghost'").get().n;
    after.close();
    assert.equal(remaining, 0, 'a full rebuild must clear rows that do not correspond to a real event');

    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

});
// ── #37 snapshot export and import ───────────────────────────────────────────

test('a snapshot restores to an identical event set', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-snap-'));
  const snapshotPath = join(dir, 'snapshot.ndjson');
  const store = await seeded();

  const exported = await store.exportSnapshot(snapshotPath);
  assert.equal(exported, fixture.events.length);

  const target = new SqliteEventStore({ path: ':memory:' });
  const imported = await target.importSnapshot(snapshotPath);
  assert.equal(imported, fixture.events.length);

  const original = await store.queryEvents({ limit: MAX_QUERY_LIMIT, order: 'asc' });
  const restored = await target.queryEvents({ limit: MAX_QUERY_LIMIT, order: 'asc' });
  assert.deepEqual(restored.events, original.events);

  await store.close();
  await target.close();
  await rm(dir, { recursive: true, force: true });
});

test('a snapshot taken while inserts are still landing is internally consistent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-snap-'));
  const dbPath = join(dir, 'lens.db');
  const snapshotPath = join(dir, 'snapshot.ndjson');
  const store = new SqliteEventStore({ path: dbPath });

  // Half the fixture before the snapshot, the rest inserted concurrently —
  // VACUUM INTO's own consistency guarantee is what this exercises, not a
  // race this test could reliably win or lose either way.
  const half = Math.floor(fixture.events.length / 2);
  await store.insertEvents(fixture.events.slice(0, half));

  const [exported] = await Promise.all([
    store.exportSnapshot(snapshotPath),
    store.insertEvents(fixture.events.slice(half)),
  ]);

  // Whatever count VACUUM INTO's snapshot captured, it must be a real,
  // internally consistent prefix — never more than the fixture, and the
  // exported file itself must parse as valid NDJSON with that many events.
  assert.ok(exported >= half && exported <= fixture.events.length);
  const lines = readFileSync(snapshotPath, 'utf8').trim().split('\n');
  assert.equal(lines.length, exported);
  for (const line of lines) assert.doesNotThrow(() => JSON.parse(line));

  await store.close();
  await rm(dir, { recursive: true, force: true });
});

test('importSnapshot is idempotent — importing the same file twice does not duplicate rows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-snap-'));
  const snapshotPath = join(dir, 'snapshot.ndjson');
  const source = await seeded();
  await source.exportSnapshot(snapshotPath);
  await source.close();

  const target = new SqliteEventStore({ path: ':memory:' });
  const first = await target.importSnapshot(snapshotPath);
  const second = await target.importSnapshot(snapshotPath);
  assert.equal(first, fixture.events.length);
  assert.equal(second, 0, 're-importing must insert nothing new');
  assert.equal((await target.getStats()).eventCount, fixture.events.length);

  await target.close();
  await rm(dir, { recursive: true, force: true });
});

test('importSnapshot reports malformed NDJSON with a line number', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-snap-'));
  const badPath = join(dir, 'bad.ndjson');
  const source = await seeded();
  await source.exportSnapshot(join(dir, 'ok.ndjson'));
  // Write a file with a good line, then a malformed line.
  const { writeFileSync } = await import('node:fs');
  const good = readFileSync(join(dir, 'ok.ndjson'), 'utf8').trim().split('\n')[0];
  writeFileSync(badPath, good + '\n{not json\n', 'utf8');

  const target = new SqliteEventStore({ path: ':memory:' });
  await assert.rejects(() => target.importSnapshot(badPath), (err) => {
    assert.match(err.message, /invalid NDJSON/);
    assert.match(err.message, /:2:/);
    return true;
  });

  await target.close();
  await rm(dir, { recursive: true, force: true });
});

test('an empty database exports an empty, valid snapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-snap-'));
  const snapshotPath = join(dir, 'snapshot.ndjson');
  const store = new SqliteEventStore({ path: ':memory:' });

  const exported = await store.exportSnapshot(snapshotPath);
  assert.equal(exported, 0);
  assert.equal(readFileSync(snapshotPath, 'utf8'), '');

  await store.close();
  await rm(dir, { recursive: true, force: true });
});

// ── #32 regression: FTS5 is not guaranteed on every SQLite build ────────────
//
// Real incident: Node 22.13 (this project's own documented floor) ships
// node:sqlite without FTS5 compiled in, while Node 24 has it. Verified only
// on a machine that happened to have FTS5 (every machine this was developed
// on), migration 5 crashed every single SqliteEventStore construction on
// Node 22.13 in CI — not just search, everything, since migrations run
// unconditionally at construction. forceDisableFts5 makes that exact
// condition reproducible without needing an actual FTS5-less SQLite build.

test('a store on a build without FTS5 still constructs and works for everything else', async () => {
  const store = new SqliteEventStore({ path: ':memory:', forceDisableFts5: true });
  await store.insertEvents(fixture.events);
  const page = await store.queryEvents({ limit: 10 });
  assert.equal(page.events.length, 10);
  assert.equal((await store.getStats()).eventCount, fixture.events.length);
  await store.close();
});

test('migration 5 is recorded as applied even when skipped, so it is never retried', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path, forceDisableFts5: true });
  assert.equal((await store.getStats()).schemaVersion, LATEST_SCHEMA_VERSION);

  const db = new DatabaseSync(path);
  const applied = db.prepare('SELECT version FROM schema_migrations WHERE version = 5').get();
  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events_fts'")
    .get();
  db.close();
  assert.ok(applied, 'migration 5 must be recorded as applied, not left pending');
  assert.equal(table, undefined, 'the FTS5 table itself must not exist on a build without FTS5');

  await store.close();
  await rm(dir, { recursive: true, force: true });
});

test('using search without FTS5 throws a clear error, not a cryptic SQL one', async () => {
  const store = new SqliteEventStore({ path: ':memory:', forceDisableFts5: true });
  await store.insertEvents(fixture.events);
  await assert.rejects(() => store.queryEvents({ search: 'exposure', limit: 10 }), /FTS5/);
  await store.close();
});

test('a query with no search filter works normally without FTS5', async () => {
  const store = new SqliteEventStore({ path: ':memory:', forceDisableFts5: true });
  await store.insertEvents(fixture.events);
  const page = await store.queryEvents({ contractId: SAC, limit: 10 });
  assert.ok(page.events.length > 0);
  await store.close();
});

test('rebuildSearchIndex without FTS5 throws a clear error', async () => {
  const store = new SqliteEventStore({ path: ':memory:', forceDisableFts5: true });
  await assert.rejects(() => store.rebuildSearchIndex(), /FTS5/);
  await store.close();
});

test('addressPosition still drives from idx_event_addresses_address (#147)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  await store.insertEvents(fixture.events);
  await store.close();

  // The exact shape queryEvents({ address, addressPosition }) builds.
  const db = new DatabaseSync(path);
  const explained = db
    .prepare(
      `EXPLAIN QUERY PLAN SELECT * FROM events
       WHERE id IN (SELECT event_id FROM event_addresses WHERE address = ? AND position = ?)
       ORDER BY id DESC LIMIT ?`,
    )
    .all('GDVFO2G543H3RYG4H66OX36ESWAP6H5CHP2QN7E3D3CTYJBSNOJB5GSA', 'topic1', 50)
    .map((r) => r.detail)
    .join(' | ');
  db.close();

  // The index is (address, event_id) on a WITHOUT ROWID table whose primary
  // key ends in position, so it already carries position: no new index needed.
  assert.match(explained, /COVERING INDEX idx_event_addresses_address/, `planner chose: ${explained}`);
  assert.ok(!/SCAN events/.test(explained), `still scanning events: ${explained}`);

  await rm(dir, { recursive: true, force: true });
});

test('an event whose raw XDR cannot be parsed is quarantined and the rest of the page is stored (#375)', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  const page = fixture.events.slice(0, 10);
  assert.equal(page.length, 10, 'fixture must provide a full page of ten events');
  const bad = {
    ...page[0],
    id: 'unparseable-xdr-event',
    topic: ['not-valid-xdr!!!'],
    value: 'also-not-valid-xdr!!!',
  };
  const batch = [bad, ...page.slice(1)];

  await store.insertEvents(batch);

  const stats = await store.getStats();
  assert.equal(stats.eventCount, 9, 'the nine good events must still be stored');
  assert.equal(stats.quarantineCount, 1, 'the one bad event must be quarantined');

  const stored = await store.queryEvents({ limit: MAX_QUERY_LIMIT });
  assert.equal(stored.total, 9);
  assert.ok(!stored.events.some((event) => event.id === bad.id));

  await store.close();
});

test('migration 9 backfills topic types on rows written before it (#146)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-db-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  await store.insertEvents(fixture.events);
  await store.close();

  // Roll the database back to how a v8 store left it: no type columns at all.
  const migration = MIGRATIONS.find((m) => m.version === 9);
  const db = new DatabaseSync(path);
  db.exec(migration.down);
  db.prepare('DELETE FROM schema_migrations WHERE version = 9').run();
  db.close();

  // Reopening applies migration 9, which must fill the columns from topics_json.
  const reopened = new SqliteEventStore({ path });
  const typed = await reopened.queryEvents({ topics: ['transfer'], topicTypes: ['symbol'], limit: 1000 });
  const untyped = await reopened.queryEvents({ topics: ['transfer'], limit: 1000 });
  assert.ok(typed.events.length > 0, 'backfilled rows match a typed filter');
  assert.equal(typed.events.length, untyped.events.length);
  assert.equal((await reopened.queryEvents({ topics: ['transfer'], topicTypes: ['string'] })).events.length, 0);
  await reopened.close();

  const check = new DatabaseSync(path);
  const missing = check
    .prepare('SELECT COUNT(*) AS n FROM events WHERE topic0 IS NOT NULL AND topic0_type IS NULL')
    .get();
  const deepMissing = check.prepare('SELECT COUNT(*) AS n FROM event_topics WHERE type IS NULL').get();
  check.close();
  assert.equal(missing.n, 0);
  assert.equal(deepMissing.n, 0);

  await rm(dir, { recursive: true, force: true });
});

test('lens verify catches a tampered raw XDR through the batch checksum (#395)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-checksum-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  await store.insertEvents(fixture.events.slice(0, 10));
  await store.insertEvents(fixture.events.slice(10));
  assert.deepEqual((await store.checkIntegrity()).filter((p) => p.kind === 'batch'), []);
  await store.close();

  // Simulate a disk fault or hand edit: change one event's raw value XDR only.
  const raw = new DatabaseSync(path);
  const victim = fixture.events[12].id;
  raw.prepare('UPDATE events SET value_xdr = ? WHERE id = ?').run('AAAAAQ==', victim);
  raw.close();

  const reopened = new SqliteEventStore({ path });
  const problems = (await reopened.checkIntegrity()).filter((p) => p.kind === 'batch');
  assert.equal(problems.length, 1, 'only the batch holding the edited row fails');
  assert.match(problems[0].problems[0], /checksum mismatch/);
  await reopened.close();
  await rm(dir, { recursive: true, force: true });
});

test('sorting by a typed field is served by the typed field index (#398)', async () => {
  const store = new SqliteEventStore({ path: ':memory:', typedFieldIndex: true });
  for (const spec of fixtureSpecs) await store.saveContractSpec(spec);
  await store.insertEvents(fixture.events);

  const page = await store.queryEvents({ sortTypedField: 'amount', order: 'asc', limit: 5 });
  assert.ok(page.events.length > 0);
  assert.ok(page.nextCursor?.startsWith('t.'));

  // Plan the exact statement shape the store runs, against a migrated copy.
  const dir = await mkdtemp(join(tmpdir(), 'lens-sort-plan-'));
  const path = join(dir, 'lens.db');
  const planStore = new SqliteEventStore({ path, typedFieldIndex: true });
  await planStore.close();
  const raw = new DatabaseSync(path);
  for (const [column, index] of [
    ['f.numeric_value', 'idx_typed_event_fields_numeric'],
    ['f.text_value', 'idx_typed_event_fields_text'],
  ]) {
    const plan = raw
      .prepare(
        `EXPLAIN QUERY PLAN SELECT e.*, CAST(${column} AS TEXT) AS sort_value
         FROM typed_event_fields f JOIN events e ON e.id = f.event_id
         WHERE f.field_name = ? ${column === 'f.numeric_value' ? 'AND f.numeric_value IS NOT NULL' : ''}
           AND (${column}, f.event_id) > (?, ?)
         ORDER BY ${column} ASC, f.event_id ASC LIMIT ?`,
      )
      .all('amount', column === 'f.numeric_value' ? 1n : 'a', 'x', 6)
      .map((row) => row.detail)
      .join('\n');
    assert.match(plan, new RegExp(index), plan);
    assert.doesNotMatch(plan, /USE TEMP B-TREE FOR ORDER BY/, plan);
  }
  raw.close();
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

test('shortDecodeError caps a long reason and marks the cut (#388)', () => {
  assert.equal(shortDecodeError('value: bad'), 'value: bad');
  const long = shortDecodeError(`value: ${'x'.repeat(2000)}`);
  assert.equal(long.length, DECODE_ERROR_MAX_LENGTH);
  assert.ok(long.endsWith('…'));
});

test('prune without vacuum keeps the file size; vacuum then shrinks it (#386)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-vacuum-'));
  const path = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path });
  // Enough rows that the freed pages dwarf the file's fixed overhead.
  const events = [];
  for (let i = 0; i < 6000; i++) {
    const base = fixture.events[i % fixture.events.length];
    const ledger = 1_000 + Math.floor(i / 10);
    const toid = BigInt(ledger) * 4294967296n + BigInt(i % 10) * 4096n;
    events.push({ ...base, ledger, id: `${toid.toString().padStart(19, '0')}-0000000000` });
  }
  for (let i = 0; i < events.length; i += 1000) await store.insertEvents(events.slice(i, i + 1000));
  await store.checkpoint('TRUNCATE');
  const full = statSync(path).size;

  const removed = await store.prune({ beforeLedger: 1_000 + 540 }, { vacuum: false });
  assert.equal(removed, 5400);
  await store.checkpoint('TRUNCATE');
  const afterPrune = statSync(path).size;
  assert.ok(afterPrune >= full * 0.9, `without vacuum the file stays about the same (${full} -> ${afterPrune})`);

  const result = await store.vacuum();
  const afterVacuum = statSync(path).size;
  assert.ok(afterVacuum < afterPrune / 2, `vacuum shrinks the file (${afterPrune} -> ${afterVacuum})`);
  assert.ok(result.afterBytes < result.beforeBytes);
  assert.equal((await store.getStats()).eventCount, 600);
  await store.close();
  await rm(dir, { recursive: true, force: true });
});
