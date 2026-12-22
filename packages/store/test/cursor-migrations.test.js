/**
 * #393: cursors must survive migrations. For every migration, the database is
 * put at the schema just before it, cursors are taken there, the store is
 * reopened (which runs the migration and everything after it), and the old
 * cursors must continue exactly where they left off: no skipped rows, no
 * repeated rows, in both orders. Contract-list cursors are checked the same
 * way. See "Migrations and cursors" in CONTRIBUTING.md.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteEventStore, MIGRATIONS, LATEST_SCHEMA_VERSION } from '../dist/index.js';

const fixture = JSON.parse(readFileSync(new URL('../../../fixtures/testnet-events.json', import.meta.url), 'utf8'));
const PAGE = 7;

const dirs = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

/** Walk every remaining page from `cursor` and return the ids. */
async function walk(store, query, cursor) {
  const ids = [];
  let next = cursor;
  do {
    const page = await store.queryEvents({ ...query, limit: PAGE, cursor: next, skipTotal: true });
    ids.push(...page.events.map((e) => e.id));
    next = page.nextCursor ?? undefined;
  } while (next);
  return ids;
}

async function walkContracts(store, cursor) {
  const ids = [];
  let next = cursor;
  do {
    const page = await store.listContractsPage(3, next);
    ids.push(...page.contracts.map((c) => c.contractId));
    next = page.nextCursor ?? undefined;
  } while (next);
  return ids;
}

test('every migration is covered', () => {
  const versions = MIGRATIONS.map((m) => m.version).sort((a, b) => a - b);
  assert.equal(versions.at(-1), LATEST_SCHEMA_VERSION);
});

// Version 1 creates the events table, so there is nothing to hold a cursor
// into before it; every later migration gets its own case.
for (const migration of [...MIGRATIONS].sort((a, b) => a.version - b.version).filter((m) => m.version > 1)) {
  test(`cursors taken before migration ${migration.version} (${migration.name}) continue after it (#393)`, async () => {
    const dir = await mkdtemp(join(tmpdir(), `lens-cursor-m${migration.version}-`));
    dirs.push(dir);
    const path = join(dir, 'lens.db');

    const seed = new SqliteEventStore({ path });
    await seed.insertEvents(fixture.events);
    const allContracts = await walkContracts(seed);
    const contractCursor = (await seed.listContractsPage(3)).nextCursor;
    await seed.migrateDown(migration.version - 1);
    await seed.close();

    // Cursors as a client holding them before the upgrade would have them.
    // They are event ids (keyset on id), so read them off the old schema.
    const raw = new DatabaseSync(path, { readOnly: true });
    const desc = raw.prepare('SELECT id FROM events ORDER BY id DESC').all().map((r) => r.id);
    raw.close();
    assert.equal(desc.length, fixture.events.length, 'rolling back kept every row');
    const asc = [...desc].reverse();
    const descCursor = desc[PAGE - 1];
    const ascCursor = asc[PAGE - 1];

    // Reopening runs this migration and every later one.
    const store = new SqliteEventStore({ path });
    try {
      assert.equal((await store.getStats()).schemaVersion, LATEST_SCHEMA_VERSION);
      // The first page's nextCursor still has the same form and value.
      assert.equal((await store.queryEvents({ limit: PAGE, skipTotal: true })).nextCursor, descCursor);
      assert.deepEqual(await walk(store, {}, descCursor), desc.slice(PAGE), 'newest-first continues');
      assert.deepEqual(await walk(store, { order: 'asc' }, ascCursor), asc.slice(PAGE), 'oldest-first continues');
      assert.deepEqual(await walkContracts(store, contractCursor), allContracts.slice(3), 'contract pages continue');
    } finally {
      await store.close();
    }
  });
}
