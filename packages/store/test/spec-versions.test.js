import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { xdr, nativeToScVal, Address } from '@stellar/stellar-sdk';
import {
  SqliteEventStore,
  SpecCache,
  ContractSpecTimeline,
  executableUpdateWasmHash,
  decodeEvent,
  MAX_QUERY_LIMIT,
} from '../dist/index.js';

// #157: one spec per Wasm version, and each event decoded with the version
// that was live at its ledger.

const CONTRACT = 'CB3IUO2Y5NFH7LDX5EOLA63WO7QSYJSOBMMZESLBC62DEPNQJPOYDULC';
const G1 = 'GBYRNL77SLMBVGJLFYVWB762E7ZJJVSGEDOU626FPOCGOMPG776JQHHT';
const G2 = 'GDVFO2G543H3RYG4H66OX36ESWAP6H5CHP2QN7E3D3CTYJBSNOJB5GSA';

const b64 = (scv) => scv.toXDR('base64');
const sym = (s) => b64(nativeToScVal(s, { type: 'symbol' }));
const hashOf = (label) => createHash('sha256').update(label).digest('hex');

/**
 * A `transfer` event spec with the given field names. The two versions below
 * declare the same event shape, so either one *matches* every event — only
 * the field names say which one decoded it, which is exactly the silent
 * mismatch the issue describes.
 */
function transferSpec([from, to, amount]) {
  const T = xdr.ScSpecTypeDef;
  const param = (name, type, location) =>
    new xdr.ScSpecEventParamV0({ doc: '', name, type, location });
  return [
    xdr.ScSpecEntry.scSpecEntryEventV0(
      new xdr.ScSpecEventV0({
        doc: '',
        lib: 'test',
        name: 'transfer',
        prefixTopics: ['transfer'],
        params: [
          param(from, T.scSpecTypeAddress(), xdr.ScSpecEventParamLocationV0.scSpecEventParamLocationTopicList),
          param(to, T.scSpecTypeAddress(), xdr.ScSpecEventParamLocationV0.scSpecEventParamLocationTopicList),
          param(amount, T.scSpecTypeI128(), xdr.ScSpecEventParamLocationV0.scSpecEventParamLocationData),
        ],
        dataFormat: xdr.ScSpecEventDataFormat.scSpecEventDataFormatSingleValue,
      }),
    ).toXDR('base64'),
  ];
}

const V1 = {
  contractId: CONTRACT,
  source: 'wasm',
  wasmHash: hashOf('v1'),
  entriesXdr: transferSpec(['from', 'to', 'amount']),
  eventCount: 1,
  fetchedAt: '2026-01-01T00:00:00.000Z',
};
const V2 = {
  contractId: CONTRACT,
  source: 'wasm',
  wasmHash: hashOf('v2'),
  entriesXdr: transferSpec(['sender', 'recipient', 'value']),
  eventCount: 1,
  fetchedAt: '2026-02-01T00:00:00.000Z',
};

/** An RPC-shaped event id: 19-digit TOID, a dash, a 10-digit index. */
function eventId(ledger, tx) {
  const toid = (BigInt(ledger) << 32n) | (BigInt(tx) << 12n);
  return `${toid.toString().padStart(19, '0')}-0000000000`;
}

function transfer(ledger, tx, amount) {
  return {
    id: eventId(ledger, tx),
    type: 'contract',
    ledger,
    ledgerClosedAt: new Date(Date.UTC(2026, 0, 1) + ledger * 5000).toISOString(),
    contractId: CONTRACT,
    topic: [sym('transfer'), b64(new Address(G1).toScVal()), b64(new Address(G2).toScVal())],
    value: b64(nativeToScVal(amount, { type: 'i128' })),
    txHash: createHash('sha256').update(`tx-${ledger}-${tx}`).digest('hex'),
    transactionIndex: tx,
    operationIndex: 0,
    inSuccessfulContractCall: true,
  };
}

/** The `executable_update` system event the host emits on an upgrade. */
function upgradeEvent(ledger, oldHash, newHash) {
  const executable = (hash) =>
    b64(xdr.ScVal.scvVec([nativeToScVal('Wasm', { type: 'symbol' }), xdr.ScVal.scvBytes(Buffer.from(hash, 'hex'))]));
  return {
    ...transfer(ledger, 9, 0),
    id: eventId(ledger, 9),
    type: 'system',
    topic: [sym('executable_update'), executable(oldHash), executable(newHash)],
    value: b64(xdr.ScVal.scvVec([])),
  };
}

const BEFORE = [transfer(100, 1, 10), transfer(150, 1, 20), transfer(199, 1, 30)];
const AFTER = [transfer(200, 1, 40), transfer(250, 1, 50)];
const ids = (events) => events.map((e) => e.id).sort();

/** Decode every stored event through the API's path and group the results by Wasm hash. */
async function typedViews(store) {
  const cache = new SpecCache((id) => store.getContractSpec(id), {
    loadVersions: (id) => store.listContractSpecVersions(id),
  });
  const page = await store.queryEvents({ contractId: CONTRACT, type: 'contract', limit: MAX_QUERY_LIMIT, order: 'asc' });
  return cache.annotate(page.events);
}

test('two Wasm versions: events on each side of the upgrade decode with their own spec (#157)', async () => {
  const store = new SqliteEventStore({ path: ':memory:', typedFieldIndex: true });
  await store.insertEvents(BEFORE);
  await store.saveContractSpec(V1);
  await store.insertEvents(AFTER);
  await store.saveContractSpec({ ...V2, fromLedger: 200 });

  const versions = await store.listContractSpecVersions(CONTRACT);
  assert.deepEqual(
    versions.map((v) => [v.fromLedger, v.wasmHash]),
    [[0, V1.wasmHash], [200, V2.wasmHash]],
  );
  assert.deepEqual(versions[1].entriesXdr, V2.entriesXdr, 'each version carries its own entries');
  assert.equal((await store.getContractSpec(CONTRACT)).wasmHash, V2.wasmHash, 'the current record is the new Wasm');

  for (const event of await typedViews(store)) {
    const before = event.ledger < 200;
    assert.equal(event.typed?.wasmHash, before ? V1.wasmHash : V2.wasmHash, `ledger ${event.ledger}: which Wasm decoded it`);
    assert.deepEqual(
      event.typed.fields.map((f) => f.name),
      before ? ['from', 'to', 'amount'] : ['sender', 'recipient', 'value'],
      `ledger ${event.ledger}: field names from the spec live at that ledger`,
    );
  }

  // The typed-field index (#156) follows the same versions, on backfill.
  const byField = async (field) =>
    ids((await store.queryEvents({ contractId: CONTRACT, typedField: field, typedGte: '0', limit: MAX_QUERY_LIMIT })).events);
  assert.deepEqual(await byField('amount'), ids(BEFORE));
  assert.deepEqual(await byField('value'), ids(AFTER));

  // ...and on insert, for an event that arrives after both versions are known.
  const late = transfer(300, 1, 60);
  await store.insertEvents([late]);
  assert.deepEqual(await byField('value'), ids([...AFTER, late]));
  await store.close();
});

test('an upgrade without a given ledger starts at the stored executable_update event (#157)', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.insertEvents([...BEFORE, upgradeEvent(200, V1.wasmHash, V2.wasmHash), ...AFTER]);
  await store.saveContractSpec(V1);
  await store.saveContractSpec(V2);
  assert.deepEqual(
    (await store.listContractSpecVersions(CONTRACT)).map((v) => [v.fromLedger, v.wasmHash]),
    [[0, V1.wasmHash], [200, V2.wasmHash]],
  );
  await store.close();
});

test('with no upgrade event stored, an upgrade starts after the newest stored event (#157)', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.insertEvents(BEFORE);
  await store.saveContractSpec(V1);
  await store.saveContractSpec(V2);
  assert.deepEqual(
    (await store.listContractSpecVersions(CONTRACT)).map((v) => [v.fromLedger, v.wasmHash]),
    [[0, V1.wasmHash], [200, V2.wasmHash]],
    'everything already indexed is taken to predate the upgrade',
  );
  await store.close();
});

test('re-saving a Wasm adds no version, and importing an older one keeps the current record (#157)', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.saveContractSpec(V1);
  await store.saveContractSpec({ ...V1, fetchedAt: '2026-03-01T00:00:00.000Z' });
  assert.equal((await store.listContractSpecVersions(CONTRACT)).length, 1, 'a refresh with no upgrade');

  await store.saveContractSpec({ ...V2, fromLedger: 500 });
  // A third Wasm learned about later, which ran before V2: history grows, the
  // current record stays V2.
  const v0 = { ...V1, wasmHash: hashOf('v0'), fromLedger: 300 };
  await store.saveContractSpec(v0);
  assert.deepEqual(
    (await store.listContractSpecVersions(CONTRACT)).map((v) => [v.fromLedger, v.wasmHash]),
    [[0, V1.wasmHash], [300, v0.wasmHash], [500, V2.wasmHash]],
  );
  assert.equal((await store.getContractSpec(CONTRACT)).wasmHash, V2.wasmHash);

  // Moving V2's start earlier replaces the version it now covers, rather than
  // leaving two V2 rows back to back.
  await store.saveContractSpec({ ...V2, fromLedger: 300 });
  assert.deepEqual(
    (await store.listContractSpecVersions(CONTRACT)).map((v) => [v.fromLedger, v.wasmHash]),
    [[0, V1.wasmHash], [300, V2.wasmHash]],
  );

  await assert.rejects(store.saveContractSpec({ ...V2, fromLedger: -1 }), /fromLedger/);
  await store.close();
});

test('a Stellar Asset Contract has no Wasm versions and still decodes from its record (#157)', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  await store.saveContractSpec({
    contractId: CONTRACT, source: 'stellar-asset', entriesXdr: [], eventCount: 0, fetchedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.deepEqual(await store.listContractSpecVersions(CONTRACT), []);
  // A SAC transfer carries the asset as a fourth topic (CAP-67).
  const sacTransfer = transfer(100, 1, 10);
  sacTransfer.topic = [...sacTransfer.topic, b64(nativeToScVal('native', { type: 'string' }))];
  await store.insertEvents([sacTransfer]);
  const [event] = await typedViews(store);
  assert.equal(event.typed?.source, 'stellar-asset');
  assert.equal('wasmHash' in event.typed, false);
  await store.close();
});

test('existing spec rows migrate to versions without a re-fetch (#157)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-spec-versions-'));
  const path = join(dir, 'lens.db');
  try {
    // A database as the previous release left it: one row per contract.
    const old = new SqliteEventStore({ path });
    await old.insertEvents(BEFORE);
    await old.migrateDown(12);
    await old.close();
    const raw = new DatabaseSync(path);
    raw
      .prepare(
        `INSERT INTO contract_specs (contract_id, source, wasm_hash, entries_xdr, event_count, error, fetched_at)
         VALUES (?, 'wasm', ?, ?, 1, NULL, ?)`,
      )
      .run(CONTRACT, V1.wasmHash, JSON.stringify(V1.entriesXdr), V1.fetchedAt);
    raw
      .prepare(
        `INSERT INTO contract_specs (contract_id, source, wasm_hash, entries_xdr, event_count, error, fetched_at)
         VALUES ('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC', 'stellar-asset', NULL, '[]', 0, NULL, ?)`,
      )
      .run(V1.fetchedAt);
    raw.close();

    // Opening migrates. Nothing here can reach a network.
    const store = new SqliteEventStore({ path });
    const versions = await store.listContractSpecVersions(CONTRACT);
    assert.deepEqual(
      versions.map((v) => ({ fromLedger: v.fromLedger, wasmHash: v.wasmHash, entriesXdr: v.entriesXdr })),
      [{ fromLedger: 0, wasmHash: V1.wasmHash, entriesXdr: V1.entriesXdr }],
    );
    assert.deepEqual(
      await store.listContractSpecVersions('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC'),
      [],
      'a record without a Wasm hash has nothing to version',
    );
    for (const event of await typedViews(store)) assert.equal(event.typed?.wasmHash, V1.wasmHash);

    // And the migrated version is a real history: an upgrade extends it.
    await store.saveContractSpec({ ...V2, fromLedger: 200 });
    assert.deepEqual(
      (await store.listContractSpecVersions(CONTRACT)).map((v) => v.fromLedger),
      [0, 200],
    );
    await store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('executableUpdateWasmHash reads the new Wasm from an upgrade event, and nothing else (#157)', () => {
  const upgrade = decodeEvent(upgradeEvent(200, V1.wasmHash, V2.wasmHash));
  assert.equal(executableUpdateWasmHash(upgrade), V2.wasmHash);
  assert.equal(executableUpdateWasmHash(decodeEvent(transfer(100, 1, 1))), null, 'a contract event');
  const toAsset = decodeEvent({
    ...upgradeEvent(200, V1.wasmHash, V2.wasmHash),
    topic: [sym('executable_update'), sym('x'), b64(xdr.ScVal.scvVec([nativeToScVal('StellarAsset', { type: 'symbol' })]))],
  });
  assert.equal(executableUpdateWasmHash(toAsset), null, 'a switch to a non-Wasm executable');
  assert.equal(executableUpdateWasmHash({ type: 'system', topicsXdr: ['not xdr', 'x', 'y'] }), null);
});

test('ContractSpecTimeline picks the version live at a ledger, and the first one before them all (#157)', () => {
  const timeline = ContractSpecTimeline.build(null, [
    { ...V2, fromLedger: 200 },
    { ...V1, fromLedger: 50 },
  ]);
  assert.equal(timeline.at(10)?.wasmHash, V1.wasmHash, 'before the first recorded version');
  assert.equal(timeline.at(50)?.wasmHash, V1.wasmHash);
  assert.equal(timeline.at(199)?.wasmHash, V1.wasmHash);
  assert.equal(timeline.at(200)?.wasmHash, V2.wasmHash);
  assert.equal(timeline.latest()?.wasmHash, V2.wasmHash);

  const invalid = [];
  const broken = ContractSpecTimeline.build(null, [{ ...V1, fromLedger: 0, entriesXdr: ['garbage'] }], (_e, hash) =>
    invalid.push(hash),
  );
  assert.equal(broken.at(0), null, 'unparseable entries decode nothing');
  assert.equal(broken.hasDecoder(), false);
  assert.deepEqual(invalid, [V1.wasmHash]);
});
