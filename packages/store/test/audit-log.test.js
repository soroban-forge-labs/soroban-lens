import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS, MemoryAdminAuditLog, SqliteAdminAuditLog, SqliteEventStore } from '../dist/index.js';

async function withDbFile(run) {
  const dir = await mkdtemp(join(tmpdir(), 'lens-audit-'));
  try {
    await run(join(dir, 'lens.db'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('SqliteAdminAuditLog stores entries in the database, newest first, with paging', async () => {
  await withDbFile(async (path) => {
    // The writer applies the v13 migration; the API then opens the event store
    // read-only and the audit log beside it.
    const writer = new SqliteEventStore({ path });
    await writer.close();
    const readOnly = new SqliteEventStore({ path, readOnly: true });
    const log = new SqliteAdminAuditLog(path);

    const a = await log.record({ keyName: 'ops', action: 'webhook.create', target: 'wh_1', requestId: 'r1', at: '2026-12-20T10:00:00.000Z' });
    await log.record({ keyName: 'ops', action: 'webhook.delete', target: 'wh_1' });
    await log.record({ keyName: 'ci', action: 'webhook.create', target: 'wh_2' });
    assert.deepEqual(a, { id: 1, at: '2026-12-20T10:00:00.000Z', keyName: 'ops', action: 'webhook.create', target: 'wh_1', requestId: 'r1' });

    const first = await log.list({ limit: 2 });
    assert.deepEqual(first.entries.map((e) => e.target), ['wh_2', 'wh_1']);
    assert.equal(first.nextCursor, 2);
    const second = await log.list({ limit: 2, before: first.nextCursor });
    assert.deepEqual(second.entries.map((e) => e.id), [1]);
    assert.equal(second.nextCursor, null);
    assert.deepEqual((await log.list({ action: 'webhook.create' })).entries.map((e) => e.target), ['wh_2', 'wh_1']);
    await log.close();
    await readOnly.close();

    // It really is in the file, not in memory.
    const db = new DatabaseSync(path);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM admin_audit_log').get().n, 3);
    db.close();
    const reopened = new SqliteAdminAuditLog(path);
    assert.equal((await reopened.list()).entries.length, 3);
    await reopened.close();
  });
});

test('SqliteAdminAuditLog refuses a database without the migration', async () => {
  await withDbFile(async (path) => {
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE unrelated (x INTEGER)');
    db.close();
    assert.throws(() => new SqliteAdminAuditLog(path), /admin_audit_log.*lens migrate/);
  });
});

test('the admin-audit-log migration rolls back cleanly', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  const { version } = MIGRATIONS.find((m) => m.name === 'admin-audit-log');
  assert.ok((await store.migrateDown(version - 1)).includes(version));
  await store.migrate();
  await store.close();
});

test('MemoryAdminAuditLog pages the same way', async () => {
  const log = new MemoryAdminAuditLog();
  for (let i = 1; i <= 5; i++) await log.record({ keyName: 'k', action: i % 2 ? 'a' : 'b', target: `t${i}` });
  const page = await log.list({ limit: 3 });
  assert.deepEqual(page.entries.map((e) => e.id), [5, 4, 3]);
  assert.deepEqual((await log.list({ before: page.nextCursor })).entries.map((e) => e.id), [2, 1]);
  assert.deepEqual((await log.list({ action: 'b' })).entries.map((e) => e.id), [4, 2]);
  await assert.rejects(log.list({ limit: 0 }), RangeError);
});
