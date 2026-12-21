import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteEventStore, ContractTypedDecoder, exportParquet } from '../dist/index.js';

const fixture = JSON.parse(readFileSync(new URL('../../../fixtures/testnet-events.json', import.meta.url), 'utf8'));
const fixtureSpecs = JSON.parse(readFileSync(new URL('../../../fixtures/testnet-specs.json', import.meta.url), 'utf8')).specs;
const SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

const dir = await mkdtemp(join(tmpdir(), 'lens-parquet-'));
after(() => rm(dir, { recursive: true, force: true }));

async function seeded() {
  const store = new SqliteEventStore({ path: ':memory:' });
  for (const spec of fixtureSpecs) await store.saveContractSpec(spec);
  await store.insertEvents(fixture.events);
  return store;
}

/** A Python with the duckdb module (CI installs it on Linux), or null to skip. */
const python = (() => {
  for (const candidate of [process.env.LENS_TEST_DUCKDB_PYTHON, 'python3', 'python'].filter(Boolean)) {
    try {
      execFileSync(candidate, ['-c', 'import duckdb'], { stdio: 'ignore' });
      return candidate;
    } catch {
      // try the next one
    }
  }
  return null;
})();

function duckdb(sql) {
  const script = 'import duckdb, json, sys\nprint(json.dumps(duckdb.sql(sys.argv[1]).fetchall(), default=str))';
  return JSON.parse(execFileSync(python, ['-c', script, sql], { encoding: 'utf8' }));
}

test('exportParquet writes a well-formed file with typed columns (#391)', async () => {
  const store = await seeded();
  const path = join(dir, 'all.parquet');
  const result = await exportParquet(store, path, {}, { rowGroupSize: 25 });
  await store.close();
  assert.equal(result.rows, fixture.events.length);
  assert.ok(result.columns.includes('f_amount'), 'decoded fields become columns where a spec exists');
  const bytes = readFileSync(path);
  assert.equal(bytes.subarray(0, 4).toString(), 'PAR1');
  assert.equal(bytes.subarray(-4).toString(), 'PAR1');
  const footer = bytes.readUInt32LE(bytes.length - 8);
  assert.ok(footer > 0 && footer < bytes.length);
});

test('the exported file loads in DuckDB with exact values (#391)', { skip: python ? false : 'needs Python with duckdb (pip install duckdb)' }, async () => {
  const store = await seeded();
  const path = join(dir, 'sac.parquet');
  const ledgers = fixture.events.filter((e) => e.contractId === SAC).map((e) => e.ledger);
  const filter = { contractId: SAC, fromLedger: Math.min(...ledgers), toLedger: Math.max(...ledgers) };
  const result = await exportParquet(store, path, filter, { rowGroupSize: 10 });
  const page = await store.queryEvents({ ...filter, limit: 1000, order: 'asc' });
  await store.close();

  const quoted = `'${path.replaceAll("'", "''")}'`;
  const [[count, contracts]] = duckdb(`SELECT count(*), count(DISTINCT contract_id) FROM ${quoted}`);
  assert.equal(count, result.rows);
  assert.equal(count, page.events.length);
  assert.equal(contracts, 1);

  const ids = duckdb(`SELECT id FROM ${quoted} ORDER BY id`).map((r) => r[0]);
  assert.deepEqual(ids, page.events.map((e) => e.id));

  // i128 amounts survive exactly: compare DuckDB's HUGEINT sum to BigInt.
  const decoder = ContractTypedDecoder.fromRecord(fixtureSpecs.find((spec) => spec.contractId === SAC));
  const expected = page.events
    .map((e) => decoder.decode(e)?.fields.find((f) => f.name === 'amount')?.value)
    .filter((v) => typeof v === 'string');
  const [[sum, withAmount]] = duckdb(
    `SELECT CAST(sum(CAST(f_amount AS HUGEINT)) AS VARCHAR), count(f_amount) FROM ${quoted}`,
  );
  assert.ok(withAmount > 0);
  assert.equal(withAmount, expected.length);
  assert.equal(sum, expected.reduce((a, b) => a + BigInt(b), 0n).toString());
  const [[timestampType]] = duckdb(`SELECT typeof(ledger_closed_at) FROM ${quoted} LIMIT 1`);
  assert.equal(timestampType, 'TIMESTAMP');
});
