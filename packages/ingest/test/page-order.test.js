import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { IngestMetrics, LensRpcClient, findOrderViolations } from '../dist/index.js';

const SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

const event = (id, ledger, ledgerClosedAt) => ({
  id, type: 'contract', ledger, ledgerClosedAt, contractId: SAC,
  topic: ['AAAADwAAAAh0cmFuc2Zlcg=='], value: 'AAAAAQ==', txHash: 'ab'.repeat(32),
  transactionIndex: 0, operationIndex: 0, inSuccessfulContractCall: true,
});

// ── #354 ledger close times never go backwards within a page ──────────────────

test('an in-order page has no violations, including several events in one ledger', () => {
  assert.deepEqual(findOrderViolations([
    event('a', 100, '2026-09-15T19:22:50Z'),
    event('b', 100, '2026-09-15T19:22:50Z'),
    event('c', 101, '2026-09-15T19:22:55Z'),
  ]), []);
  assert.deepEqual(findOrderViolations([]), []);
});

test('a decreasing ledger sequence is a ledger violation', () => {
  const [v, ...rest] = findOrderViolations([
    event('a', 101, '2026-09-15T19:22:55Z'),
    event('b', 100, '2026-09-15T19:22:50Z'),
  ]);
  assert.deepEqual(rest, []);
  assert.equal(v.kind, 'ledger');
  assert.equal(v.index, 1);
  assert.equal(v.previous.ledger, 101);
  assert.equal(v.event.id, 'b');
});

test('a later ledger that closed earlier is a close_time violation', () => {
  const violations = findOrderViolations([
    event('a', 100, '2026-09-15T19:22:55Z'),
    event('b', 101, '2026-09-15T19:22:50Z'),
  ]);
  assert.deepEqual(violations.map((v) => v.kind), ['close_time']);
});

test('an unparseable close time is not reported as reordering', () => {
  assert.deepEqual(findOrderViolations([
    event('a', 100, 'not a time'),
    event('b', 101, '2026-09-15T19:22:50Z'),
  ]), []);
});

test('an out-of-order page from the RPC logs a warning and counts on /metrics, and is still returned', async () => {
  const page = [
    event('e1', 120, '2026-09-15T19:23:00Z'),
    event('e2', 118, '2026-09-15T19:22:50Z'), // ledger goes backwards
    event('e3', 121, '2026-09-15T19:22:40Z'), // close time goes backwards
    event('e4', 122, '2026-09-15T19:23:10Z'),
  ];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { id } = JSON.parse(body);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({
      jsonrpc: '2.0', id, result: { events: page, cursor: 'c', latestLedger: 130, oldestLedger: 10 },
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const metrics = new IngestMetrics();
  const warnings = [];
  const client = new LensRpcClient({
    rpcUrl: `http://127.0.0.1:${port}/secret-key`, metrics, onWarning: (m) => warnings.push(m),
  });
  let batch;
  try {
    batch = await client.getEvents({ filters: [], startLedger: 100 });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  assert.equal(batch.events.length, 4, 'the page is still returned: the check reports, it does not drop');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], new RegExp(`getEvents page from 127\\.0\\.0\\.1:${port} goes backwards 2 time\\(s\\); first at event e2: ledger 118 follows ledger 120`));
  assert.doesNotMatch(warnings[0], /secret-key/);
  const text = metrics.render();
  assert.match(text, /^# TYPE lens_ledger_order_violations_total counter$/m);
  assert.match(text, /^lens_ledger_order_violations_total\{kind="ledger"\} 1$/m);
  assert.match(text, /^lens_ledger_order_violations_total\{kind="close_time"\} 1$/m);
});

test('the violation counter is on /metrics at zero before anything goes wrong', () => {
  const text = new IngestMetrics().render();
  assert.match(text, /^lens_ledger_order_violations_total\{kind="ledger"\} 0$/m);
  assert.match(text, /^lens_ledger_order_violations_total\{kind="close_time"\} 0$/m);
});
