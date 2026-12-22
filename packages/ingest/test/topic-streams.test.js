import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  EventPoller,
  IngestMetrics,
  MemoryCursorStore,
  RecordedRpcClient,
  defaultCursorKey,
} from '../dist/index.js';

// #356: a stream defined by topic filters alone, every contract's matching
// events. The recording is real testnet traffic: SEP-41 `transfer` events
// with no contract filter, two pages of ten, from three contracts.
const RECORDING = fileURLToPath(new URL('../../../fixtures/testnet-topic-recording.json', import.meta.url));
const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));

async function recording() {
  const fixture = JSON.parse(await readFile(RECORDING, 'utf8'));
  const pages = fixture.exchanges.filter((e) => e.method === 'getEvents');
  return { fixture, pages, filter: pages[0].args.filters[0], startLedger: pages[0].args.startLedger };
}

async function take(stream, n) {
  const out = [];
  for await (const batch of stream) {
    out.push(batch);
    if (out.length >= n) break;
  }
  return out;
}

test('a topic-only stream reads every matching contract from a recorded response', async () => {
  const { fixture, pages, filter, startLedger } = await recording();
  const recorded = pages.flatMap((p) => p.response.events);
  assert.equal(new Set(recorded.map((e) => e.contractId)).size, 3, 'the recording holds three contracts');

  const cursors = new MemoryCursorStore();
  const metrics = new IngestMetrics();
  const options = { contractIds: [], topics: filter.topics, startLedger, pageSize: 10 };
  const poller = new EventPoller(options, { client: new RecordedRpcClient(fixture), cursors, metrics });
  const batches = await take(poller.stream(), 2);
  const events = batches.flatMap((b) => b.events);

  // Every event, from all three contracts, exactly once.
  assert.deepEqual(events.map((e) => e.id), recorded.map((e) => e.id));
  assert.equal(new Set(events.map((e) => e.contractId)).size, 3);

  // The request carried the topics and no contract id.
  assert.equal(filter.contractIds, undefined);

  // One cursor for the whole stream, keyed without a contract but with the
  // topics, so changing --topic starts a new stream rather than resuming this one.
  const key = defaultCursorKey(fixture.meta.rpcUrl, [], { topics: filter.topics });
  assert.equal(poller.cursorKey, key);
  assert.notEqual(key, defaultCursorKey(fixture.meta.rpcUrl, [], {}));
  // The first page's cursor is saved once the consumer asks for the second.
  assert.equal((await cursors.load(key))?.cursor, pages[0].response.cursor);

  // Per-contract metrics still work without a contract key.
  const series = metrics.render().split('\n').filter((l) => l.startsWith('lens_events_ingested_total{'));
  assert.ok(series.length >= 2, series.join('\n'));
});

test('dedupe works without a contract key: a replayed page is dropped', async () => {
  const { pages, filter, startLedger } = await recording();
  const page = pages[0].response;
  let served = 0;
  const abort = new AbortController();
  const client = {
    rpcUrl: 'https://soroban-testnet.stellar.org',
    async retention() { return { latestLedger: page.latestLedger, oldestLedger: page.oldestLedger }; },
    // The node serves the same page twice, as after a crash mid-write.
    async getEvents() {
      // A fully deduplicated page yields nothing, so stop from here.
      if (++served >= 2) abort.abort();
      return { ...page, cursor: `${page.cursor}-${served}` };
    },
  };
  const poller = new EventPoller({ contractIds: [], topics: filter.topics, startLedger, pageSize: 10 }, {
    client, cursors: new MemoryCursorStore(), signal: abort.signal, sleep: async () => abort.abort(),
  });
  const ids = [];
  for await (const batch of poller.stream()) {
    ids.push(...batch.events.map((e) => e.id));
  }
  assert.equal(served, 2);
  assert.equal(ids.length, page.events.length);
  assert.equal(new Set(ids).size, ids.length);
});

// ── the standalone CLI ────────────────────────────────────────────────────────

const run = promisify(execFile);
async function cli(args, env = {}) {
  try {
    const { stdout, stderr } = await run('node', [BIN, ...args], {
      env: { ...process.env, LENS_CONTRACT_IDS: '', LENS_RPC_HEADERS: '', LENS_FACTORIES: '', ...env },
      timeout: 30_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

test('the ingest CLI still refuses a run with neither a contract nor a topic', async () => {
  const { code, stderr } = await cli(['--no-resume', '--once']);
  assert.equal(code, 2);
  assert.match(stderr, /at least one --contract is required, or a --topic filter to read every contract/);
});

test('the ingest CLI runs on --topic alone and emits every contract\'s events', async () => {
  const { pages, startLedger } = await recording();
  const page = pages[0].response;
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { id, method, params } = JSON.parse(body);
    response.setHeader('content-type', 'application/json');
    const result = method === 'getNetwork'
      ? { passphrase: 'Test SDF Network ; September 2015', protocolVersion: 23 }
      : method === 'getHealth'
        ? { status: 'healthy', latestLedger: page.latestLedger, oldestLedger: page.oldestLedger, ledgerRetentionWindow: 1 }
        : (requests.push(params), { ...page, events: page.events.slice(0, 9) });
    response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let result;
  try {
    result = await cli([
      '--network', 'testnet', '--rpc-url', `http://127.0.0.1:${server.address().port}`,
      '--topic', 'sym:transfer', '--topic', '*', '--topic', '*',
      '--start-ledger', String(startLedger), '--no-resume', '--once',
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /watching every contract/);
  const emitted = result.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(emitted.length, 9);
  assert.equal(new Set(emitted.map((e) => e.contractId)).size, new Set(page.events.slice(0, 9).map((e) => e.contractId)).size);
  assert.equal(requests[0].filters[0].contractIds, undefined, 'no contract filter was sent');
  assert.deepEqual(requests[0].filters[0].topics, [['AAAADwAAAAh0cmFuc2Zlcg==', '*', '*']]);
});

test('reading every contract on mainnet warns about the volume', async () => {
  // Fails at the unreachable RPC after the warning; only the warning matters.
  const { stderr } = await cli(
    ['--network', 'mainnet', '--rpc-url', 'http://127.0.0.1:1', '--topic', 'sym:transfer', '--no-resume', '--once',
      '--retry-attempts', '1'],
  );
  assert.match(stderr, /no --contract, so every mainnet contract matching the topic filter is read/);
});
