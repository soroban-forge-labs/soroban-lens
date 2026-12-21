/**
 * #392: query plan regression tests. Each scenario runs a real store call,
 * captures every SELECT the store actually prepared (SQL and bound values, by
 * wrapping node:sqlite's StatementSync), and runs EXPLAIN QUERY PLAN on it.
 * A step that reads `events` or `typed_event_fields` with a bare `SCAN` (no
 * index) fails the test, so an index change or a new query that falls back
 * to a full table scan is caught in CI rather than in production.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteEventStore } from '../dist/index.js';

const fixture = JSON.parse(readFileSync(new URL('../../../fixtures/testnet-events.json', import.meta.url), 'utf8'));
const fixtureSpecs = JSON.parse(readFileSync(new URL('../../../fixtures/testnet-specs.json', import.meta.url), 'utf8')).specs;
const SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

/** Tables a query must never read without an index. */
const GUARDED = /^(?:SCAN) (events|typed_event_fields|e|f)(?: |$)(?!.*USING)/;

const dir = await mkdtemp(join(tmpdir(), 'lens-query-plans-'));
const path = join(dir, 'lens.db');
const store = new SqliteEventStore({ path, typedFieldIndex: true });
for (const spec of fixtureSpecs) await store.saveContractSpec(spec);
await store.insertEvents(fixture.events);

after(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

/** Run `fn`, returning every SELECT it executed with its bound values. */
async function captureSelects(fn) {
  const captured = [];
  const originals = {};
  for (const method of ['all', 'get', 'iterate']) {
    originals[method] = StatementSync.prototype[method];
    StatementSync.prototype[method] = function (...args) {
      const sql = this.sourceSQL;
      if (/^\s*SELECT\b/i.test(sql) && !/^\s*SELECT\s+1\s*$/i.test(sql)) captured.push({ sql, args });
      return originals[method].apply(this, args);
    };
  }
  try {
    await fn();
  } finally {
    for (const [method, original] of Object.entries(originals)) StatementSync.prototype[method] = original;
  }
  return captured;
}

function planOf({ sql, args }) {
  const raw = new DatabaseSync(path, { readOnly: true });
  try {
    return raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((row) => row.detail);
  } finally {
    raw.close();
  }
}

const scenarios = [
  ['list: newest events', () => store.queryEvents({ limit: 20 })],
  ['list: one contract, with its count', () => store.queryEvents({ contractId: SAC, limit: 20 })],
  ['list: contract and ledger range', () => store.queryEvents({ contractId: SAC, fromLedger: 1, toLedger: 99_999_999, limit: 20 })],
  ['list: next page by cursor', async () => {
    const first = await store.queryEvents({ contractId: SAC, limit: 5, skipTotal: true });
    await store.queryEvents({ contractId: SAC, limit: 5, cursor: first.nextCursor, skipTotal: true });
  }],
  ['list: by transaction hash', () => store.queryEvents({ txHash: fixture.events[0].txHash, limit: 20 })],
  ['count: contract filter', () => store.queryEvents({ contractId: SAC, limit: 1 })],
  ['count: topic filter', () => store.queryEvents({ topics: ['transfer'], limit: 1 })],
  ['topic: first-topic filter', () => store.queryEvents({ topics: ['transfer'], limit: 20, skipTotal: true })],
  ['topic: contract and topic', () => store.queryEvents({ contractId: SAC, topics: ['transfer'], limit: 20 })],
  ['topic: listTopics for a contract', () => store.listTopics(SAC, { position: 0, limit: 10 })],
  ['topic: countByTopic', () => store.countByTopic(10)],
  ['typed: equality', () => store.queryEvents({ typedField: 'sep0011_asset', typedValue: 'native', limit: 20 })],
  ['typed: i128 range', () => store.queryEvents({ contractId: SAC, typedField: 'amount', typedGte: '1000000', limit: 20 })],
  ['typed: sort by amount', () => store.queryEvents({ sortTypedField: 'amount', limit: 20, skipTotal: true })],
  ['typed: distinct values', () => store.listTypedFieldValues({ contractId: SAC, eventName: 'transfer', field: 'to' })],
];

for (const [name, run] of scenarios) {
  test(`query plan uses an index — ${name} (#392)`, async () => {
    const selects = await captureSelects(run);
    assert.ok(selects.length > 0, 'the scenario ran at least one SELECT');
    for (const select of selects) {
      const plan = planOf(select);
      const scans = plan.filter((detail) => GUARDED.test(detail));
      assert.deepEqual(scans, [], `full scan in:\n${select.sql}\nplan:\n${plan.join('\n')}`);
    }
  });
}

test('one contract and a ledger range narrows on the contract first (#385)', async () => {
  const selects = await captureSelects(() =>
    store.queryEvents({ contractId: SAC, fromLedger: 1, toLedger: 99_999_999, limit: 20, skipTotal: true }),
  );
  const main = selects.find((s) => /ORDER BY/.test(s.sql));
  assert.ok(main, 'the list SELECT ran');
  const plan = planOf(main);
  assert.ok(
    plan.some((d) => d.includes('idx_events_contract_ledger (contract_id=?')),
    `expected idx_events_contract_ledger:\n${plan.join('\n')}`,
  );
});
