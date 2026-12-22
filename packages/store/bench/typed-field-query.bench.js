#!/usr/bin/env node
/**
 * Benchmark typed field queries (#193): with `typedFieldIndex` enabled,
 * build a large SAC-style transfer dataset, save the Stellar Asset Contract
 * spec so every row gets typed-field-indexed, then time
 * `EventQuery.typedField`/`typedValue`/`typedGt`/`typedLt` lookups against
 * it, alongside the equivalent full-table-scan cost with the index disabled.
 *
 *   node packages/store/bench/typed-field-query.bench.js            # 200,000 rows, a smoke run
 *   node packages/store/bench/typed-field-query.bench.js --rows 10000000   # the real target (#193): 10M rows
 *   LENS_BENCH_TYPED_ROWS=10000000 node packages/store/bench/typed-field-query.bench.js
 *
 * Not part of `npm test`: slow, and about performance, not correctness.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { SqliteEventStore } from '../dist/index.js';

const { values } = parseArgs({
  options: {
    rows: { type: 'string', default: process.env.LENS_BENCH_TYPED_ROWS ?? '200000' },
  },
});

const ROWS = Number(values.rows);
const BATCH_SIZE = 5000;
const SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const SPEC = {
  contractId: SAC,
  source: 'stellar-asset',
  entriesXdr: [],
  eventCount: 3,
  fetchedAt: new Date().toISOString(),
};

if (!Number.isInteger(ROWS) || ROWS < 1000) throw new Error('--rows must be an integer >= 1000');
if (ROWS < 10_000_000) {
  console.error(`note: ${ROWS.toLocaleString()} rows is a smoke run; #193's target is 10,000,000.`);
}

// A minimal base64 ScVal topic/value payload is not worth hand-rolling XDR
// for here: insertDecoded() lets the benchmark write already-decoded
// `LensEvent`s directly, with a `transfer { from, to, amount }` shape typed
// decoding will actually see, and skip the XDR round trip entirely so the
// benchmark measures the typed-field index, not the decoder.
function transferEvent(i) {
  const amount = (i % 1_000_000) + 1; // spread for range queries; fits a signed 64-bit int
  const ledger = 1000 + Math.floor(i / 10);
  return {
    id: `${String(ledger).padStart(19, '0')}-${String(i % 10).padStart(10, '0')}`,
    contractId: SAC,
    type: 'contract',
    ledger,
    ledgerClosedAt: new Date(1_700_000_000_000 + ledger * 5000).toISOString(),
    txHash: `${String(i).padStart(64, '0')}`,
    transactionIndex: i % 10,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    topics: [
      { type: 'symbol', value: 'transfer' },
      { type: 'address', value: `GA${String(i % 5000).padStart(54, '0')}` },
      { type: 'address', value: `GB${String((i + 1) % 5000).padStart(54, '0')}` },
    ],
    topicsXdr: ['', '', ''],
    value: { type: 'i128', value: String(amount) },
    valueXdr: '',
    indexedAt: new Date().toISOString(),
  };
}

function median(values) {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

async function timeQuery(store, query, trials = 11) {
  const timings = [];
  let rows = -1;
  for (let i = 0; i < trials; i++) {
    const start = performance.now();
    const page = await store.queryEvents({ ...query, skipTotal: true });
    timings.push(performance.now() - start);
    rows = page.events.length;
  }
  return { p50: median(timings), rows };
}

async function seed(store) {
  await store.saveContractSpec(SPEC);
  let inserted = 0;
  while (inserted < ROWS) {
    const batch = [];
    for (let i = 0; i < BATCH_SIZE && inserted + batch.length < ROWS; i++) batch.push(transferEvent(inserted + i));
    inserted += await store.insertDecoded(batch);
    if (inserted % 500_000 < BATCH_SIZE) console.error(`  seeded ${inserted.toLocaleString()} / ${ROWS.toLocaleString()}`);
  }
  await store.checkpoint('TRUNCATE');
}

async function run(typedFieldIndex) {
  const dir = await mkdtemp(join(tmpdir(), 'lens-typed-query-bench-'));
  const store = new SqliteEventStore({ path: join(dir, 'bench.db'), typedFieldIndex, checkpointIntervalMs: 0 });
  try {
    console.error(`Seeding ${ROWS.toLocaleString()} rows (typedFieldIndex=${typedFieldIndex})...`);
    const seedStart = performance.now();
    await seed(store);
    console.error(`  seed took ${((performance.now() - seedStart) / 1000).toFixed(1)}s`);

    const equality = await timeQuery(store, { contractId: SAC, typedField: 'amount', typedValue: '500000', limit: 50 });
    const range = await timeQuery(store, {
      contractId: SAC,
      typedField: 'amount',
      typedGte: '900000',
      typedLt: '900100',
      limit: 50,
    });
    return { equality, range };
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

async function main() {
  const indexed = await run(true);
  const unindexed = await run(false);

  console.log(`Typed field queries over ${ROWS.toLocaleString()} rows, contract ${SAC}:`);
  console.log(
    `  equality (typedField+typedValue) — indexed: ${indexed.equality.p50.toFixed(2)}ms (${indexed.equality.rows} rows), ` +
      `unindexed: ${unindexed.equality.p50.toFixed(2)}ms (${unindexed.equality.rows} rows)`,
  );
  console.log(
    `  range (typedGte+typedLt)         — indexed: ${indexed.range.p50.toFixed(2)}ms (${indexed.range.rows} rows), ` +
      `unindexed: ${unindexed.range.p50.toFixed(2)}ms (${unindexed.range.rows} rows)`,
  );
  const speedup = (op) => (unindexed[op].p50 / indexed[op].p50).toFixed(1);
  console.log(`  index speedup: equality ${speedup('equality')}x, range ${speedup('range')}x`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
