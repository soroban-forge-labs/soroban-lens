import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  LATEST_SCHEMA_VERSION,
  MIGRATIONS,
  POSTGRES_MIGRATIONS,
  PostgresEventStore,
  SqliteEventStore,
} from '../dist/index.js';

// #358: source accounts, one row per transaction, from the real recording.
const RECORDING = fileURLToPath(new URL('../../../fixtures/testnet-transaction-sources.json', import.meta.url));
const A = 'GAAPN4WY6BXUZ5ZSANNJTKGMH2X2VBCR7I6ZD3P6ZLVAYZTVYVEC3DIA';
const B = 'GCN3SMZZRURUDI3PHW3LK3DUOEHSA7JHL3FWYQHA6PVG4VY5KHW4DDL5';

async function rows() {
  const fixture = JSON.parse(await readFile(RECORDING, 'utf8'));
  return Object.entries(fixture.transactions).map(([txHash, tx], i) => ({ txHash, sourceAccount: i % 2 ? B : A, ledger: tx.ledger }));
}

test('sources are saved once per hash and read back by hash', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  try {
    const sources = await rows();
    assert.equal(await store.saveTransactionSources(sources), 4);
    // A replayed page: nothing new, and the first value stands.
    assert.equal(await store.saveTransactionSources([{ ...sources[0], sourceAccount: B }]), 0);
    assert.equal(await store.saveTransactionSources([]), 0);

    const read = await store.getTransactionSources([sources[0].txHash, sources[1].txHash, sources[0].txHash, 'f'.repeat(64)]);
    assert.deepEqual(read, new Map([[sources[0].txHash, A], [sources[1].txHash, B]]));
    assert.deepEqual(await store.getTransactionSources([]), new Map());
  } finally {
    await store.close();
  }
});

test('bad rows are refused before anything is written', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  try {
    const [good] = await rows();
    for (const bad of [
      { ...good, txHash: 'not-a-hash' },
      { ...good, txHash: good.txHash.toUpperCase() },
      { ...good, sourceAccount: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC' },
      { ...good, ledger: -1 },
    ]) {
      await assert.rejects(store.saveTransactionSources([good, bad]), TypeError);
    }
    assert.deepEqual(await store.getTransactionSources([good.txHash]), new Map());
  } finally {
    await store.close();
  }
});

test('lookups past SQLite\'s parameter limit are chunked', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  try {
    const many = Array.from({ length: 1_200 }, (_, i) => ({ txHash: i.toString(16).padStart(64, '0'), sourceAccount: A, ledger: i }));
    assert.equal(await store.saveTransactionSources(many), 1_200);
    assert.equal((await store.getTransactionSources(many.map((s) => s.txHash))).size, 1_200);
  } finally {
    await store.close();
  }
});

test('the transaction-sources migration adds the table on both backends and rolls back cleanly', async () => {
  for (const list of [MIGRATIONS, POSTGRES_MIGRATIONS]) {
    const m = list.find((x) => x.name === 'transaction-sources');
    assert.ok(m, 'transaction-sources migration exists');
    assert.match(m.up, /CREATE TABLE transaction_sources/);
    assert.match(m.up, /idx_transaction_sources_account/);
    assert.match(m.down, /DROP TABLE IF EXISTS transaction_sources/);
  }
  const version = MIGRATIONS.find((x) => x.name === 'transaction-sources').version;
  assert.ok(version <= LATEST_SCHEMA_VERSION);

  const store = new SqliteEventStore({ path: ':memory:' });
  try {
    assert.ok((await store.migrateDown(version - 1)).includes(version));
    await assert.rejects(store.getTransactionSources(['0'.repeat(64)]), /no such table: transaction_sources/);
    await store.migrate();
    const [first] = await rows();
    assert.equal(await store.saveTransactionSources([first]), 1);
  } finally {
    await store.close();
  }
});

test('the Postgres store writes in one statement and reads with ANY', async () => {
  const calls = [];
  const pool = {
    async query(text, values = []) {
      calls.push({ text, values });
      if (text.startsWith('SELECT tx_hash')) return { rows: [{ tx_hash: values[0][0], source_account: A }], rowCount: 1 };
      return { rows: [], rowCount: values[0]?.length ?? 0 };
    },
    async connect() { return { query: pool.query, release() {} }; },
    async end() {},
  };
  const store = new PostgresEventStore(pool, { countCacheTtlMs: 0 });
  const sources = await rows();
  assert.equal(await store.saveTransactionSources(sources), 4);
  assert.match(calls[0].text, /INSERT INTO transaction_sources[\s\S]*unnest\(\$1::text\[\], \$2::text\[\], \$3::bigint\[\]\)[\s\S]*ON CONFLICT \(tx_hash\) DO NOTHING/);
  assert.deepEqual(calls[0].values, [sources.map((s) => s.txHash), sources.map((s) => s.sourceAccount), sources.map((s) => s.ledger)]);
  const read = await store.getTransactionSources([sources[0].txHash, sources[0].txHash]);
  assert.deepEqual(read, new Map([[sources[0].txHash, A]]));
  assert.deepEqual(calls[1].values, [[sources[0].txHash]], 'deduplicated before the query');
  await assert.rejects(store.saveTransactionSources([{ ...sources[0], ledger: 1.5 }]), TypeError);
  assert.equal(calls.length, 2);
});
