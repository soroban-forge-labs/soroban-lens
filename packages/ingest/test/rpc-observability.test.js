import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  EventPoller,
  IngestMetrics,
  LensRpcClient,
  MemoryCursorStore,
  MAX_CONTRACT_LABELS,
  endpointLabel,
  logRpcPages,
  parseLogLevel,
} from '../dist/index.js';

const SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

const event = (ledger, n) => ({
  id: `${String(ledger).padStart(19, '0')}-000000000${n}`,
  type: 'contract',
  ledger,
  ledgerClosedAt: '2026-09-15T19:22:52Z',
  contractId: SAC,
  topic: [],
  value: 'AAAAAQ==',
  txHash: 'ab'.repeat(32),
  transactionIndex: 0,
  operationIndex: n,
  inSuccessfulContractCall: true,
});

function scriptedClient(pages) {
  let i = 0;
  return {
    rpcUrl: 'https://rpc.example',
    async retention() { return { latestLedger: 500, oldestLedger: 1 }; },
    async getEvents() {
      const page = pages[Math.min(i++, pages.length - 1)];
      return { latestLedger: 500, oldestLedger: 1, ...page };
    },
  };
}

// ── #349 per-page RPC latency at debug level ──────────────────────────────────

test('debug logs each getEvents page with stream, latency, count and ledger range', async () => {
  const debug = [];
  const info = [];
  const abort = new AbortController();
  let sleeps = 0;
  const poller = new EventPoller({ contractIds: [SAC], startLedger: 100 }, {
    client: scriptedClient([
      { events: [event(120, 0), event(125, 1)], cursor: 'c1' },
      { events: [], cursor: 'c2' },
    ]),
    cursors: new MemoryCursorStore(),
    signal: abort.signal,
    // Caught up after each short page: stop after the second.
    sleep: async () => { if (++sleeps === 2) abort.abort(); },
    log: (m) => info.push(m),
    debug: (m) => debug.push(m),
  });
  for await (const _ of poller.stream()) { /* drain */ }

  assert.equal(debug.length, 2, debug.join('\n'));
  assert.match(debug[0], new RegExp(`^getEvents stream=${SAC} latency_ms=\\d+ events=2 ledgers=120\\.\\.125$`));
  // An empty page in cursor mode spans up to the node's tip.
  assert.match(debug[1], new RegExp(`^getEvents stream=${SAC} latency_ms=\\d+ events=0 ledgers=cursor\\.\\.500$`));
  assert.ok(!info.some((m) => m.includes('latency_ms')), 'nothing extra at info');
});

test('without a debug logger the poller logs nothing per page', async () => {
  const info = [];
  const abort = new AbortController();
  const poller = new EventPoller({ contractIds: [SAC], startLedger: 100 }, {
    client: scriptedClient([{ events: [event(120, 0)], cursor: 'c1' }, { events: [], cursor: 'c2' }]),
    cursors: new MemoryCursorStore(),
    signal: abort.signal,
    sleep: async () => abort.abort(),
    log: (m) => info.push(m),
  });
  for await (const _ of poller.stream()) { /* drain */ }
  assert.ok(!info.some((m) => m.includes('getEvents')), info.join('\n'));
});

test('the latency is measured around the call, and other methods pass through', async () => {
  let now = 1_000;
  const client = {
    rpcUrl: 'https://rpc.example',
    async retention() { return { latestLedger: 9, oldestLedger: 1 }; },
    async getEvents() {
      now += 1_234;
      return { events: [], cursor: 'c', latestLedger: 9, oldestLedger: 1 };
    },
  };
  const lines = [];
  const wrapped = logRpcPages(client, (m) => lines.push(m), () => now);
  await wrapped.getEvents({ filters: [{ type: 'contract' }], startLedger: 3 });
  assert.deepEqual(lines, ['getEvents stream=* latency_ms=1234 events=0 ledgers=3..9']);
  assert.equal(wrapped.rpcUrl, 'https://rpc.example');
  assert.deepEqual(await wrapped.retention(), { latestLedger: 9, oldestLedger: 1 });
});

test('LENS_LOG_LEVEL accepts info and debug only', () => {
  assert.equal(parseLogLevel(undefined), 'info');
  assert.equal(parseLogLevel(''), 'info');
  assert.equal(parseLogLevel('INFO'), 'info');
  assert.equal(parseLogLevel(' debug '), 'debug');
  assert.throws(() => parseLogLevel('trace'), RangeError);
});

// ── #350 getEvents latency histogram labelled by method and endpoint ──────────

test('endpoint labels keep the host and drop credentials, paths and query strings', () => {
  assert.equal(endpointLabel('https://soroban-testnet.stellar.org'), 'soroban-testnet.stellar.org');
  assert.equal(endpointLabel('https://user:secret@rpc.example.com:8443/v1/API_KEY?token=x'), 'rpc.example.com:8443');
  assert.equal(endpointLabel('not a url'), 'unknown');
});

test('the duration histogram carries method and endpoint labels with every bucket', async () => {
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { id } = JSON.parse(body);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({
      jsonrpc: '2.0', id, result: { events: [], cursor: 'c', latestLedger: 20, oldestLedger: 10 },
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const metrics = new IngestMetrics();
  // A key in the path must never reach the label.
  const client = new LensRpcClient({ rpcUrl: `http://127.0.0.1:${port}/secret-key`, metrics });
  try {
    await client.getEvents({ filters: [], startLedger: 10 });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  const text = metrics.render();
  const labels = `method="getEvents",endpoint="127.0.0.1:${port}"`;
  for (const le of ['0.01', '0.05', '0.1', '0.25', '0.5', '1', '2.5', '5', '10', '30', '+Inf']) {
    assert.match(text, new RegExp(`^lens_rpc_request_duration_seconds_bucket\\{${labels.replace(/[.]/g, '\\.')},le="${le.replace(/[.+]/g, '\\$&')}"\\} \\d+$`, 'm'), le);
  }
  assert.ok(text.includes(`lens_rpc_request_duration_seconds_count{${labels}} 1\n`));
  assert.ok(text.includes('# TYPE lens_rpc_request_duration_seconds histogram'));
  assert.ok(!text.includes('secret-key'));
});

test('durations recorded without an endpoint are labelled unknown', () => {
  const metrics = new IngestMetrics();
  metrics.rpcDuration('getHealth', 0.2);
  assert.ok(metrics.render().includes('lens_rpc_request_duration_seconds_count{method="getHealth",endpoint="unknown"} 1\n'));
});

// ── #351 events dropped by dedupe ─────────────────────────────────────────────

test('the dedupe counter is declared, starts empty, and shares the contract label cap', () => {
  const metrics = new IngestMetrics();
  let text = metrics.render();
  assert.ok(text.includes('# TYPE lens_events_deduplicated_total counter'));
  assert.ok(!text.includes('lens_events_deduplicated_total{'));

  metrics.eventsDeduplicated(0, 'CZERO');
  for (let i = 0; i < MAX_CONTRACT_LABELS + 2; i++) metrics.eventsDeduplicated(1, `C${i}`);
  text = metrics.render();
  assert.ok(!text.includes('contract="CZERO"'), 'a zero count adds no series');
  const series = text.split('\n').filter((l) => l.startsWith('lens_events_deduplicated_total{'));
  assert.equal(series.length, MAX_CONTRACT_LABELS + 1);
  assert.ok(text.includes('lens_events_deduplicated_total{contract="other"} 2\n'));
});
