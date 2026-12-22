import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteEventStore, PostgresEventStore, copyStore, digestStore } from '../dist/index.js';

const fixture = JSON.parse(readFileSync(new URL('../../../fixtures/testnet-events.json', import.meta.url), 'utf8'));
const fixtureSpecs = JSON.parse(readFileSync(new URL('../../../fixtures/testnet-specs.json', import.meta.url), 'utf8')).specs;

const dirs = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function sqlite(name, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), `lens-copy-${name}-`));
  dirs.push(dir);
  return new SqliteEventStore({ path: join(dir, 'lens.db'), ...options });
}

async function seededSource() {
  const source = await sqlite('source');
  for (const spec of fixtureSpecs) await source.saveContractSpec(spec);
  await source.insertEvents(fixture.events);
  await source.saveStreamState({ key: 'default', cursor: 'c-123', ledger: 4695999, updatedAt: '2026-12-01T00:00:00Z' });
  return source;
}

async function assertCopied(source, target) {
  const [a, b] = [await digestStore(source), await digestStore(target)];
  assert.equal(b.count, fixture.events.length);
  assert.deepEqual(b, a, 'row counts and checksums match');
  assert.equal((await target.getStats()).eventCount, fixture.events.length);
  assert.equal((await target.listContractSpecs()).length, (await source.listContractSpecs()).length);
  assert.equal((await target.loadStreamState('default'))?.cursor, 'c-123', 'indexer cursors are copied');
}

test('store copy moves events, specs and cursors and verifies counts and checksums (#394)', async () => {
  const source = await seededSource();
  const target = await sqlite('target');
  const result = await copyStore(source, target, { batchSize: 7, checkpointName: 'fixture' });
  assert.equal(result.events, fixture.events.length);
  assert.equal(result.inserted, fixture.events.length);
  assert.equal(result.resumedAfter, null);
  assert.equal(result.verification.matches, true);
  await assertCopied(source, target);

  // Running it again is a no-op that still verifies.
  const again = await copyStore(source, target, { batchSize: 7, checkpointName: 'fixture' });
  assert.equal(again.inserted, 0);
  assert.equal(again.verification.matches, true);
  await source.close();
  await target.close();
});

test('store copy resumes after a failure part-way through (#394)', async () => {
  const source = await seededSource();
  const target = await sqlite('resume-target');
  let batches = 0;
  const flaky = new Proxy(target, {
    get(obj, prop) {
      if (prop === 'insertDecoded') {
        return async (events) => {
          if (++batches === 3) throw new Error('connection reset');
          return obj.insertDecoded(events);
        };
      }
      const value = obj[prop];
      return typeof value === 'function' ? value.bind(obj) : value;
    },
  });
  await assert.rejects(() => copyStore(source, flaky, { batchSize: 10, checkpointName: 'resume' }), /connection reset/);
  assert.equal((await target.getStats()).eventCount, 20, 'two batches committed before the failure');

  const resumed = await copyStore(source, target, { batchSize: 10, checkpointName: 'resume' });
  assert.equal(resumed.resumedAfter, fixture.events.map((e) => e.id).sort()[19]);
  assert.equal(resumed.events, fixture.events.length - 20, 'only the remainder is re-read');
  assert.equal(resumed.verification.matches, true);
  await assertCopied(source, target);
  await source.close();
  await target.close();
});

const postgresUrl = process.env.LENS_TEST_POSTGRES_URL;
if (!postgresUrl) {
  test('store copy from SQLite into Postgres (#394)', { skip: 'set LENS_TEST_POSTGRES_URL to run it' }, () => {});
} else {
  test('store copy from SQLite into Postgres compares row counts and checksums (#394)', async () => {
    const schema = `lens_copy_${randomUUID().replaceAll('-', '')}`;
    const source = await seededSource();
    const target = await PostgresEventStore.connect({ connectionString: postgresUrl, schema, max: 2 });
    try {
      const result = await copyStore(source, target, { batchSize: 25, checkpointName: 'pg' });
      assert.equal(result.verification.matches, true);
      await assertCopied(source, target);
    } finally {
      await source.close();
      await target.close();
      const pg = await import('pg');
      const Pool = pg.Pool ?? pg.default.Pool;
      const pool = new Pool({ connectionString: postgresUrl, max: 1 });
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  });
}
