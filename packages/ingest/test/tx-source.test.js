import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Account, Keypair, MuxedAccount, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import {
  IngestMetrics,
  TransactionSourceResolver,
  rpcTransactionFetcher,
  sourceAccountOf,
} from '../dist/index.js';

// #358 against recorded testnet traffic: one getEvents page and the raw
// getTransaction response for each of its transactions (one a fee bump).
const RECORDING = fileURLToPath(new URL('../../../fixtures/testnet-transaction-sources.json', import.meta.url));

async function recording() {
  return JSON.parse(await readFile(RECORDING, 'utf8'));
}

/** A fetcher answering from the recording, counting calls and calls in flight. */
function recordedFetcher(fixture, { delayMs = 0 } = {}) {
  const stats = { calls: [], inFlight: 0, most: 0 };
  const fetch = async (hash) => {
    stats.calls.push(hash);
    stats.inFlight++;
    stats.most = Math.max(stats.most, stats.inFlight);
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    stats.inFlight--;
    const raw = fixture.transactions[hash] ?? fixture.notFound;
    return { status: raw.status, ledger: raw.ledger, ...(raw.envelopeXdr ? { envelopeXdr: raw.envelopeXdr } : {}) };
  };
  return { fetch, stats };
}

/** What the envelope says, read independently with the SDK's own parser. */
function expectedSource(envelopeXdr) {
  const tx = TransactionBuilder.fromXDR(envelopeXdr, Networks.TESTNET);
  return 'innerTransaction' in tx ? tx.innerTransaction.source : tx.source;
}

test('the source account comes from each recorded envelope; a fee bump gives the inner source', async () => {
  const fixture = await recording();
  const txs = Object.values(fixture.transactions);
  assert.equal(txs.length, 4);
  for (const raw of txs) {
    const source = sourceAccountOf(raw.envelopeXdr);
    assert.match(source, /^G[A-Z2-7]{55}$/);
    assert.equal(source, expectedSource(raw.envelopeXdr));
  }
  const bump = txs.find((t) => t.feeBump);
  assert.ok(bump, 'the recording holds a fee bump');
  const outer = TransactionBuilder.fromXDR(bump.envelopeXdr, Networks.TESTNET);
  assert.equal(sourceAccountOf(bump.envelopeXdr), outer.innerTransaction.source);
  // The fee payer is a different account here, and is not what is reported.
  assert.notEqual(outer.feeSource, outer.innerTransaction.source);
});

test('a muxed source is reported as its base account', () => {
  const keypair = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7));
  const muxed = new MuxedAccount(new Account(keypair.publicKey(), '1'), '42');
  const tx = new TransactionBuilder(muxed, { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.bumpSequence({ bumpTo: '2' }))
    .setTimeout(0)
    .build();
  assert.match(tx.source, /^M/);
  assert.equal(sourceAccountOf(tx.toXDR()), keypair.publicKey());
});

test('one page is resolved with one lookup per distinct transaction, then from the cache', async () => {
  const fixture = await recording();
  const events = fixture.getEvents.events;
  assert.equal(events.length, 8);
  const hashes = events.map((e) => e.txHash);
  const { fetch, stats } = recordedFetcher(fixture);
  const metrics = new IngestMetrics();
  const resolver = new TransactionSourceResolver({ fetch, onLookup: () => metrics.txSourceLookup() });

  const found = await resolver.resolve(hashes);
  assert.equal(stats.calls.length, 4, '8 events from 4 transactions: 4 getTransaction calls');
  assert.equal(new Set(stats.calls).size, 4);
  assert.equal(found.size, 4);
  for (const [hash, info] of found) {
    assert.equal(info.sourceAccount, expectedSource(fixture.transactions[hash].envelopeXdr));
    assert.equal(info.ledger, fixture.transactions[hash].ledger);
  }

  // The same page again (a replay) costs nothing.
  const again = await resolver.resolve(hashes);
  assert.equal(stats.calls.length, 4);
  assert.deepEqual([...again], [...found]);
  assert.equal(resolver.lookups, 4);
  assert.match(metrics.render(), /^lens_tx_source_lookups_total 4$/m);
});

test('a transaction the node no longer has is left out, and asked again later', async () => {
  const fixture = await recording();
  assert.equal(fixture.notFound.status, 'NOT_FOUND');
  const { fetch, stats } = recordedFetcher(fixture);
  const resolver = new TransactionSourceResolver({ fetch });
  const gone = fixture._source.notFoundHash;
  const known = Object.keys(fixture.transactions)[0];
  const found = await resolver.resolve([gone, known]);
  assert.deepEqual([...found.keys()], [known]);
  await resolver.resolve([gone]);
  assert.deepEqual(stats.calls.filter((h) => h === gone).length, 2);
});

test('lookups run a few at a time and the cache stays bounded', async () => {
  const fixture = await recording();
  const { fetch, stats } = recordedFetcher(fixture, { delayMs: 20 });
  const hashes = Object.keys(fixture.transactions);
  const resolver = new TransactionSourceResolver({ fetch, concurrency: 2, cacheSize: 3 });
  await resolver.resolve(hashes);
  assert.equal(stats.most, 2);
  // Four sources in a cache of three: the oldest is looked up again.
  await resolver.resolve(hashes);
  assert.deepEqual(stats.calls.slice(4), [hashes[0]]);
  assert.throws(() => new TransactionSourceResolver({ fetch, concurrency: 0 }), RangeError);
});

test('rpcTransactionFetcher reads raw getTransaction responses over JSON-RPC', async () => {
  const fixture = await recording();
  const asked = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { id, method, params } = JSON.parse(body);
    asked.push({ method, params });
    const result = fixture.transactions[params.hash] ?? fixture.notFound;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const fetch = rpcTransactionFetcher({ rpcUrl: `http://127.0.0.1:${server.address().port}`, retry: { attempts: 1 } });
    const [hash, raw] = Object.entries(fixture.transactions)[0];
    assert.deepEqual(await fetch(hash), { status: 'SUCCESS', ledger: raw.ledger, envelopeXdr: raw.envelopeXdr });
    const missing = await fetch(fixture._source.notFoundHash);
    assert.equal(missing.status, 'NOT_FOUND');
    assert.equal(missing.envelopeXdr, undefined);
    assert.deepEqual(asked.map((a) => a.method), ['getTransaction', 'getTransaction']);
    assert.deepEqual(asked[0].params, { hash });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
