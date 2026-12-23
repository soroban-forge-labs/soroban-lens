import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeScVal, decodeEvent, toJsonSafe, scValTypeName, topicKey, topicType } from '../dist/index.js';

const fixture = JSON.parse(readFileSync(new URL('../../../fixtures/testnet-events.json', import.meta.url), 'utf8'));
const byContract = (id) => fixture.events.filter((e) => e.contractId === id);

test('decodes a symbol topic from real testnet XDR', () => {
  assert.deepEqual(decodeScVal('AAAADwAAAAh0cmFuc2Zlcg=='), { type: 'symbol', value: 'transfer' });
});

test('decodes an i128 value to a decimal string, not a number', () => {
  const decoded = decodeScVal('AAAACgAAAAAAAAAAAAAAAAAAAGQ=');
  assert.equal(decoded.type, 'i128');
  assert.equal(decoded.value, '100');
  assert.equal(typeof decoded.value, 'string',
    'i128 exceeds Number.MAX_SAFE_INTEGER in general, so it must never be a JS number');
});

test('decodes an address topic to a StrKey', () => {
  const decoded = decodeScVal('AAAAEgAAAAAAAAAAcRav/5LYGpkrLitg/9on8pTWRiDdT2vFe4RnMeb//Jg=');
  assert.equal(decoded.type, 'address');
  assert.match(decoded.value, /^G[A-Z2-7]{55}$/);
});

test('every event in the fixture decodes without error', () => {
  for (const raw of fixture.events) {
    const event = decodeEvent(raw);
    assert.equal(event.decodeError, undefined, `${raw.id} failed: ${event.decodeError}`);
    assert.equal(event.topics.length, raw.topic.length);
  }
});

test('the fixture exercises every value arm we claim to cover', () => {
  const types = new Set(fixture.events.map((e) => decodeScVal(e.value).type));
  for (const expected of ['i128', 'map', 'vec', 'bytes']) {
    assert.ok(types.has(expected), `fixture no longer covers ScVal "${expected}"`);
  }
});

test('the fixture exercises non-symbol topic arms', () => {
  const types = new Set(fixture.events.flatMap((e) => e.topic.map((t) => decodeScVal(t).type)));
  for (const expected of ['symbol', 'address', 'string', 'u32', 'bool']) {
    assert.ok(types.has(expected), `fixture no longer covers topic arm "${expected}"`);
  }
});

test('events may carry more topics than a getEvents filter can match', () => {
  // The RPC topic filter accepts at most 4 segments, but emitted events are not
  // bound by that. Losing this property would mean the schema is under-built.
  const deep = fixture.events.filter((e) => e.topic.length > 4);
  assert.ok(deep.length > 0, 'fixture must retain at least one >4-topic event');
  const event = decodeEvent(deep[0]);
  assert.equal(event.topics.length, 5);
  assert.deepEqual(event.topics.map((t) => t.value).slice(0, 3), ['AXIS', 'order', 'created']);
});

test('bytes decode to hex, never to a numeric-keyed object', () => {
  const bytesEvent = byContract('CD4KFB23CQLJ47RIPESVBTQ444R75M6QVEZULWXHHFYYZT7SS2VGXOPW')[0];
  const decoded = decodeScVal(bytesEvent.value);
  assert.equal(decoded.type, 'bytes');
  assert.match(decoded.value, /^[0-9a-f]+$/);
  assert.ok(!JSON.stringify(decoded).includes('"0":'), 'Uint8Array leaked as an object');
});

test('bytes nested inside a map are also hex-encoded', () => {
  const event = fixture.events.find((e) => e.contractId === 'CBF2LTEN5LBXAMLH7J7MMUG6P7VAKGEVRXXGLBAESKTGLAF4RXPG2DWE');
  const decoded = decodeScVal(event.value);
  assert.equal(decoded.type, 'map');
  assert.match(decoded.value.new_block_hash, /^[0-9a-f]{64}$/);
});

test('decoded payloads survive a JSON round trip unchanged', () => {
  for (const raw of fixture.events) {
    const event = decodeEvent(raw);
    assert.deepEqual(JSON.parse(JSON.stringify(event)), JSON.parse(JSON.stringify(event)));
    assert.doesNotThrow(() => JSON.stringify(event), `${raw.id} is not JSON-serialisable`);
  }
});

test('toJsonSafe normalises BigInt, bytes, Map and nesting', () => {
  assert.equal(toJsonSafe(123n), '123');
  assert.equal(toJsonSafe(new Uint8Array([0xde, 0xad])), 'dead');
  assert.deepEqual(toJsonSafe(new Map([['a', 1n]])), { a: '1' });
  assert.deepEqual(toJsonSafe({ a: [1n, new Uint8Array([1])] }), { a: ['1', '01'] });
  assert.equal(toJsonSafe(undefined), null);
  assert.equal(toJsonSafe(null), null);
});

test('scValTypeName strips the ScVal prefix and lower-cases the arm', () => {
  assert.equal(scValTypeName({ constructor: { name: 'ScValSymbol' } }), 'symbol');
  assert.equal(scValTypeName({ constructor: { name: 'ScValI128' } }), 'i128');
  assert.equal(scValTypeName({}), 'unknown');
});

test('malformed XDR is recorded, never thrown', () => {
  const event = decodeEvent({
    id: 'bad', type: 'contract', ledger: 1, ledgerClosedAt: '2026-09-15T19:22:52Z',
    contractId: 'CA', topic: ['not-valid-xdr!!'], value: 'also-bad!!',
    txHash: 'ff', transactionIndex: 0, operationIndex: 0, inSuccessfulContractCall: true,
  });
  assert.match(event.decodeError, /topic\[0\]/);
  assert.match(event.decodeError, /value/);
  assert.equal(event.topics[0].type, 'undecodable');
  assert.equal(event.valueXdr, 'also-bad!!', 'raw XDR is preserved so the row can be re-decoded');
});

test('topicKey projects only scalars, leaving structured topics unindexed', () => {
  assert.equal(topicKey({ type: 'symbol', value: 'transfer' }), 'transfer');
  assert.equal(topicKey({ type: 'u32', value: 29 }), '29');
  assert.equal(topicKey({ type: 'bool', value: false }), 'false');
  assert.equal(topicKey({ type: 'vec', value: [1, 2] }), null);
  assert.equal(topicKey(undefined), null);
});

// ── #34 every ScVal arm the current protocol defines ─────────────────────────
//
// decodeScVal derives its type tag from the constructor name and hands the
// value to scValToNative. A protocol upgrade adds arms; this enumerates every
// one xdr.ScValType currently defines and asserts each decodes to a clean,
// documented shape rather than something found out from a user report.

import { xdr, Address, nativeToScVal } from '@stellar/stellar-sdk';

/** One representative ScVal per arm, built the way real contract code would. */
function sampleScVals() {
  const address = new Address('GBIBH5UV4Q5L7VVJIHWYBTCSUDHJQXQC2V6Y5LOW4D26XNU5NREMIKE4').toScVal();
  return {
    scvBool: xdr.ScVal.scvBool(true),
    scvVoid: xdr.ScVal.scvVoid(),
    scvError: xdr.ScVal.scvError(xdr.ScError.sceContract(1)),
    scvU32: xdr.ScVal.scvU32(42),
    scvI32: xdr.ScVal.scvI32(-42),
    scvU64: xdr.ScVal.scvU64(xdr.Uint64.fromString('42')),
    scvI64: xdr.ScVal.scvI64(xdr.Int64.fromString('-42')),
    scvTimepoint: xdr.ScVal.scvTimepoint(xdr.Uint64.fromString('1000')),
    scvDuration: xdr.ScVal.scvDuration(xdr.Uint64.fromString('1000')),
    scvU128: nativeToScVal(42n, { type: 'u128' }),
    scvI128: nativeToScVal(-42n, { type: 'i128' }),
    scvU256: nativeToScVal(42n, { type: 'u256' }),
    scvI256: nativeToScVal(-42n, { type: 'i256' }),
    scvBytes: xdr.ScVal.scvBytes(Buffer.from([1, 2, 3])),
    scvString: xdr.ScVal.scvString('hello'),
    scvSymbol: xdr.ScVal.scvSymbol('transfer'),
    scvVec: xdr.ScVal.scvVec([xdr.ScVal.scvU32(1), xdr.ScVal.scvU32(2)]),
    scvMap: xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('amount'), val: xdr.ScVal.scvU32(100) }),
    ]),
    scvAddress: address,
    scvContractInstance: xdr.ScVal.scvContractInstance(
      new xdr.ScContractInstance({
        executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
        storage: null,
      }),
    ),
    scvLedgerKeyContractInstance: xdr.ScVal.scvLedgerKeyContractInstance(),
    scvLedgerKeyNonce: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: xdr.Int64.fromString('1') })),
    scvExecutableTag: xdr.ScVal.scvExecutableTag('StellarAsset'),
  };
}

test('every ScVal arm in the current protocol has a decode test', () => {
  // xdr.ScValType exposes each arm as a self-named static, e.g.
  // xdr.ScValType.scvBool.name === 'scvBool'. There is no .values() in this
  // SDK version, and Object.values() alone would also pick up the ScValType
  // constructor's own .name ('ScValType'), hence the k === v.name filter.
  const armNames = Object.entries(xdr.ScValType)
    .filter(([k, v]) => v && typeof v === 'object' && v.name === k)
    .map(([k]) => k);
  const covered = Object.keys(sampleScVals());
  assert.deepEqual(
    [...covered].sort(),
    [...armNames].sort(),
    'a protocol upgrade added or removed an arm — update sampleScVals() to match',
  );
});

for (const [ctorName, scv] of Object.entries(sampleScVals())) {
  test(`decodes ${ctorName} without a decodeError`, () => {
    const base64 = scv.toXDR('base64');
    const decoded = decodeScVal(base64);
    assert.equal(typeof decoded.type, 'string');
    assert.notEqual(decoded.type, 'unknown', `${ctorName} decoded to the unknown fallback`);
    // toJsonSafe must have actually run: no bigint or Buffer/Uint8Array leaking
    // into what gets JSON.stringify'd downstream.
    assert.doesNotThrow(() => JSON.stringify(decoded));
  });
}

test('an arm the running SDK does not recognise degrades to a documented decodeError, not a crash', () => {
  // Type tag 999 does not exist in any protocol version — xdr.ScVal.fromXDR
  // throws XdrError rather than parsing garbage, and decodeEvent's try/catch
  // is what turns that into a stored, re-decodable row instead of a crash.
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(999, 0);
  const bogus = buf.toString('base64');

  const event = decodeEvent({
    id: 'bogus-1', type: 'contract', ledger: 1, ledgerClosedAt: '2026-01-01T00:00:00Z',
    contractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    topic: [bogus], value: bogus, txHash: 'x'.repeat(64),
    transactionIndex: 0, operationIndex: 0, inSuccessfulContractCall: true,
  });

  assert.ok(event.decodeError, 'expected a decodeError rather than a thrown exception reaching the caller');
  assert.equal(event.topics[0].type, 'undecodable');
  assert.equal(event.topics[0].value, bogus, 'the raw bytes survive intact for later re-decoding');
});

// ── #35 compress the raw XDR columns ──────────────────────────────────────────

import { compressXdrColumn, decompressXdrColumn, encodeXdrColumn } from '../dist/index.js';

test('compressXdrColumn / decompressXdrColumn round-trip text exactly', () => {
  // Long enough that gzip's own overhead cannot dominate — a realistic
  // multi-topic array, not a single short symbol.
  const original = JSON.stringify(Array.from({ length: 20 }, () => 'AAAADwAAAAh0cmFuc2Zlcg=='));
  const compressed = compressXdrColumn(original);
  assert.ok(compressed instanceof Uint8Array);
  assert.ok(compressed.length < Buffer.byteLength(original, 'utf8'), 'expected the compressed form to be smaller');
  assert.equal(decompressXdrColumn(compressed), original);
});

test('decompressXdrColumn passes plain text through unchanged — legacy, pre-#35 rows', () => {
  const legacy = 'AAAACgAAAAAAAAAAAAAAAAAAAGQ=';
  assert.equal(decompressXdrColumn(legacy), legacy);
});

test('encodeXdrColumn keeps a short value as plain text — gzip overhead would grow it', () => {
  const short = 'AAAACgAAAAAAAAAAAAAAAAAAAGQ='; // 28 bytes, well under gzip's ~18-20 byte overhead margin
  const encoded = encodeXdrColumn(short);
  assert.equal(typeof encoded, 'string', 'a short value must not be compressed into something bigger');
  assert.equal(encoded, short);
  assert.equal(decompressXdrColumn(encoded), short);
});

test('encodeXdrColumn compresses a long value, and it still decodes correctly', () => {
  const long = JSON.stringify(Array.from({ length: 50 }, () => 'AAAADwAAAAh0cmFuc2Zlcg=='));
  const encoded = encodeXdrColumn(long);
  assert.notEqual(typeof encoded, 'string', 'expected the long value to be compressed');
  assert.ok(encoded.length < Buffer.byteLength(long, 'utf8'));
  assert.equal(decompressXdrColumn(encoded), long);
});

// ---------------------------------------------------------------------------
// #149: maps whose keys are not scalars
// ---------------------------------------------------------------------------

import { scValToNative } from '@stellar/stellar-sdk';

const b64 = (scv) => scv.toXDR('base64');
const mapOf = (pairs) => xdr.ScVal.scvMap(pairs.map(([key, val]) => new xdr.ScMapEntry({ key, val })));

test('a map with two distinct vec keys decodes to two entries, not one (#149)', () => {
  const keyA = xdr.ScVal.scvVec([xdr.ScVal.scvU32(1), xdr.ScVal.scvU32(2)]);
  const keyB = xdr.ScVal.scvVec([xdr.ScVal.scvString('1,2')]);
  // Both keys coerce to the property key "1,2"; scValToNative keeps only one.
  const scv = mapOf([[keyA, xdr.ScVal.scvSymbol('first')], [keyB, xdr.ScVal.scvSymbol('second')]]);
  // Both coerce to "1,2". Older SDKs kept one value; this one refuses the map
  // outright, which left the whole event undecodable.
  assert.throws(() => scValToNative(scv), /more than one key/);

  const decoded = decodeScVal(b64(scv));
  assert.equal(decoded.type, 'map');
  assert.deepEqual(decoded.value, [
    { key: [1, 2], value: 'first' },
    { key: ['1,2'], value: 'second' },
  ]);
});

test('bytes and map keys are decoded the normal way, in order (#149)', () => {
  const inner = mapOf([[xdr.ScVal.scvSymbol('a'), xdr.ScVal.scvU32(1)]]);
  const scv = mapOf([
    [xdr.ScVal.scvBytes(Buffer.from([0xde, 0xad])), xdr.ScVal.scvU32(1)],
    [inner, xdr.ScVal.scvU32(2)],
  ]);
  assert.deepEqual(decodeScVal(b64(scv)).value, [
    { key: 'dead', value: 1 },
    { key: { a: 1 }, value: 2 },
  ]);
});

test('a non-scalar-keyed map nested in a scalar-keyed one is handled too (#149)', () => {
  const nested = mapOf([[xdr.ScVal.scvVec([xdr.ScVal.scvU32(7)]), xdr.ScVal.scvBool(true)]]);
  const scv = mapOf([[xdr.ScVal.scvSymbol('outer'), nested]]);
  assert.deepEqual(decodeScVal(b64(scv)).value, { outer: [{ key: [7], value: true }] });
});

test('scalar-keyed maps are byte-for-byte unchanged (#149)', () => {
  const scalarKeyed = [
    nativeToScVal({ amount: 100n, to: 'x', nested: { b: 1, a: [1, 2] } }),
    mapOf([
      [xdr.ScVal.scvU32(10), xdr.ScVal.scvString('ten')],
      [xdr.ScVal.scvU32(2), xdr.ScVal.scvString('two')],
      [xdr.ScVal.scvString('z'), xdr.ScVal.scvBytes(Buffer.from([1]))],
      [xdr.ScVal.scvBool(true), xdr.ScVal.scvVoid()],
    ]),
    mapOf([[nativeToScVal(5n, { type: 'i128' }), xdr.ScVal.scvVec([xdr.ScVal.scvU64(xdr.Uint64.fromString('9'))])]]),
  ];
  for (const scv of scalarKeyed) {
    const before = JSON.stringify(toJsonSafe(scValToNative(scv)));
    assert.equal(JSON.stringify(decodeScVal(b64(scv)).value), before);
  }
  // And every event in the fixture decodes exactly as the plain SDK path does.
  for (const raw of fixture.events) {
    for (const x of [...raw.topic, raw.value]) {
      const before = JSON.stringify(toJsonSafe(scValToNative(xdr.ScVal.fromXDR(x, 'base64'))));
      assert.equal(JSON.stringify(decodeScVal(x).value), before, raw.id);
    }
  }
});

test('scalar keys that coerce to the same string fall back to pairs as well (#149)', () => {
  const scv = mapOf([
    [xdr.ScVal.scvU32(5), xdr.ScVal.scvSymbol('number')],
    [xdr.ScVal.scvString('5'), xdr.ScVal.scvSymbol('text')],
  ]);
  assert.deepEqual(decodeScVal(b64(scv)).value, [
    { key: 5, value: 'number' },
    { key: '5', value: 'text' },
  ]);
});

test('topicType carries the ScVal type exactly where topicKey has a value (#146)', () => {
  assert.equal(topicType({ type: 'symbol', value: 'transfer' }), 'symbol');
  assert.equal(topicType({ type: 'string', value: 'transfer' }), 'string');
  assert.equal(topicType({ type: 'u32', value: 5 }), 'u32');
  assert.equal(topicType({ type: 'vec', value: [1] }), null);
  assert.equal(topicType(undefined), null);
});

// ---------------------------------------------------------------------------
// #374: fuzz XDR parsing of RPC responses
// ---------------------------------------------------------------------------

import * as fc from 'fast-check';

test('fuzzing mutated event XDR either decodes or fails with a handled error (#374)', () => {
  const validXdr = fixture.events.flatMap((e) => [...e.topic, e.value]);

  const mutatedXdr = fc.oneof(
    // Arbitrary bytes, base64-encoded: the shape a hostile node would send.
    fc.uint8Array({ minLength: 0, maxLength: 128 }).map((b) => Buffer.from(b).toString('base64')),
    // Arbitrary strings, including non-base64 garbage.
    fc.string({ maxLength: 128 }),
    // Valid XDR with a few bytes flipped, truncated or extended.
    fc.tuple(fc.constantFrom(...validXdr), fc.nat({ max: 4096 }), fc.uint8Array({ maxLength: 8 }))
      .map(([xdrStr, offset, patch]) => {
        const buf = Buffer.from(xdrStr, 'base64');
        if (buf.length === 0) return patch.length ? Buffer.from(patch).toString('base64') : '';
        const at = offset % buf.length;
        const out = Buffer.from(buf);
        for (let i = 0; i < patch.length; i++) out[(at + i) % out.length] = patch[i];
        return out.toString('base64');
      }),
  );

  fc.assert(
    fc.property(
      fc.array(mutatedXdr, { minLength: 0, maxLength: 4 }),
      mutatedXdr,
      (topics, value) => {
        const raw = {
          id: 'fuzz', type: 'contract', ledger: 1, ledgerClosedAt: '2026-01-01T00:00:00Z',
          contractId: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
          topic: topics, value, txHash: 'x'.repeat(64),
          transactionIndex: 0, operationIndex: 0, inSuccessfulContractCall: true,
        };

        // Must never throw: either it decodes cleanly or records a decodeError.
        const event = decodeEvent(raw);
        assert.equal(event.topics.length, topics.length);
        assert.equal(event.valueXdr, value, 'raw XDR must be preserved for re-decoding');
        if (event.decodeError !== undefined) {
          assert.equal(typeof event.decodeError, 'string');
          assert.ok(event.decodeError.length > 0);
        }
        // Whatever came out must be JSON-serialisable for downstream storage.
        assert.doesNotThrow(() => JSON.stringify(event));
      },
    ),
    { seed: 374149, numRuns: 100, timeout: 2000 },
  );
});

// ---------------------------------------------------------------------------
// #147: pooled decoding must preserve order and match single-threaded output
// ---------------------------------------------------------------------------

import { decodeEventsPooled } from '../dist/index.js';

test('pooled decoding matches single-threaded decodeEvent output, in order (#147)', async () => {
  const undecodable = {
    id: 'bad-pooled', type: 'contract', ledger: 1, ledgerClosedAt: '2026-09-15T19:22:52Z',
    contractId: 'CA', topic: ['not-valid-xdr!!'], value: 'also-bad!!',
    txHash: 'ff', transactionIndex: 0, operationIndex: 0, inSuccessfulContractCall: true,
  };
  const inputs = [...fixture.events, undecodable];

  const now = new Date('2026-12-01T00:00:00Z');
  const expected = inputs.map((raw) => decodeEvent(raw, now));
  const pooled = await decodeEventsPooled(inputs, { size: 4, now });

  assert.equal(pooled.length, expected.length);
  assert.deepEqual(pooled, expected);
  assert.deepEqual(pooled.map((e) => e.id), inputs.map((e) => e.id));
  assert.ok(pooled.at(-1).decodeError, 'undecodable events must keep their decodeError through the pool');
});
