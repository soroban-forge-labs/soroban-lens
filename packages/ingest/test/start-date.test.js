import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { StartDateError, findStartLedger, parseStartDate, rpcLedgerCloseTimes } from '../dist/index.js';

// #362: --start-date. The ledger source is a fake with irregular close times
// (5 to 7 seconds apart, as real ledgers are), so the search can't just divide.

const OLDEST = 6_000_000;
const COUNT = 120_000; // about a week of ledgers, a typical retention window
const LATEST = OLDEST + COUNT - 1;
const BASE = Date.UTC(2026, 11, 14) / 1000;

function fakeLedgers() {
  const times = new Array(COUNT);
  let t = BASE;
  for (let i = 0; i < COUNT; i++) {
    times[i] = t;
    t += 5 + ((i * 7919) % 3); // 5, 6 or 7 seconds
  }
  const source = {
    calls: 0,
    async bounds() {
      this.calls++;
      return { oldest: { ledger: OLDEST, closeTime: times[0] }, latest: { ledger: LATEST, closeTime: times[COUNT - 1] } };
    },
    async closeTime(ledger) {
      this.calls++;
      assert.ok(ledger >= OLDEST && ledger <= LATEST, `asked for ${ledger}, outside the window`);
      return times[ledger - OLDEST];
    },
  };
  /** The right answer, by linear scan. */
  const firstAtOrAfter = (unix) => OLDEST + times.findIndex((time) => time >= unix);
  return { source, times, firstAtOrAfter };
}

test('dates and zoned date-times parse; anything ambiguous or malformed does not', () => {
  assert.equal(parseStartDate('2026-03-01').toISOString(), '2026-03-01T00:00:00.000Z');
  assert.equal(parseStartDate(' 2026-03-01T09:30:00Z ').toISOString(), '2026-03-01T09:30:00.000Z');
  assert.equal(parseStartDate('2026-03-01T09:30+01:00').toISOString(), '2026-03-01T08:30:00.000Z');
  assert.equal(parseStartDate('2026-03-01T09:30:00.250-05:00').toISOString(), '2026-03-01T14:30:00.250Z');
  for (const bad of ['', '1 March', '2026-3-1', '2026-03-01T09:30', '2026-03-01 09:30Z', '1772323200', '2026-02-30', '2026-13-01']) {
    assert.throws(() => parseStartDate(bad), StartDateError, JSON.stringify(bad));
  }
});

test('finds the first ledger at or after the date in O(log n) lookups', async () => {
  const { source, times, firstAtOrAfter } = fakeLedgers();
  const budget = Math.ceil(Math.log2(COUNT)) + 1; // the bounds call plus the search
  const targets = [
    times[1] - 1, // just after the oldest closed
    times[500], // exactly a close time
    times[500] + 1, // between two ledgers
    times[COUNT / 2] + 3,
    times[COUNT - 2] + 1, // the latest ledger
    times[COUNT - 1], // exactly the latest
  ];
  for (const unix of targets) {
    source.calls = 0;
    const found = await findStartLedger(source, new Date(unix * 1000));
    assert.equal(found.ledger, firstAtOrAfter(unix), `target ${unix}`);
    assert.equal(found.closeTime, times[found.ledger - OLDEST]);
    assert.ok(found.closeTime >= unix);
    assert.ok(found.ledger === OLDEST || times[found.ledger - OLDEST - 1] < unix, 'and the ledger before closed earlier');
    assert.equal(found.lookups, source.calls);
    assert.ok(source.calls <= budget, `${source.calls} lookups for ${COUNT} ledgers, budget ${budget}`);
  }
  // Sub-second dates round up: nothing closes between whole seconds.
  const found = await findStartLedger(source, new Date(times[700] * 1000 - 400));
  assert.equal(found.ledger, OLDEST + 700);
});

test('a date before retention is a clear error naming the window', async () => {
  const { source, times } = fakeLedgers();
  await assert.rejects(
    findStartLedger(source, new Date((times[0] - 1) * 1000)),
    (error) =>
      error instanceof StartDateError &&
      error.message.includes("before this RPC node's retention") &&
      error.message.includes(`oldest ledger is ${OLDEST}`) &&
      error.message.includes(new Date(times[0] * 1000).toISOString().replace('.000Z', 'Z')),
  );
  // Exactly the oldest close time is still inside.
  assert.equal((await findStartLedger(source, new Date(times[0] * 1000))).ledger, OLDEST);
});

test('after the latest ledger: the next ledger if the date has passed, an error if it is in the future', async () => {
  const { source, times } = fakeLedgers();
  const latestClose = times[COUNT - 1];
  const now = () => (latestClose + 10) * 1000;
  const next = await findStartLedger(source, new Date((latestClose + 4) * 1000), now);
  assert.equal(next.ledger, LATEST + 1);
  assert.equal(next.lookups, 1);
  await assert.rejects(findStartLedger(source, new Date((latestClose + 60) * 1000), now), /in the future/);
});

// ── over JSON-RPC ─────────────────────────────────────────────────────────────

/** A node with ledgers OLDEST..LATEST that answers getLedgers one ledger at a time, like soroban-rpc. */
async function fakeRpc({ events = [] } = {}) {
  const { times } = fakeLedgers();
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { id, method, params } = JSON.parse(body);
    requests.push({ method, params });
    const window = { latestLedger: LATEST, latestLedgerCloseTime: String(times[COUNT - 1]), oldestLedger: OLDEST, oldestLedgerCloseTime: String(times[0]) };
    let result;
    switch (method) {
      case 'getLatestLedger':
        result = { id: 'x', protocolVersion: 23, sequence: LATEST };
        break;
      case 'getLedgers': {
        const l = params.startLedger;
        result = { ...window, cursor: String(l), ledgers: [{ hash: 'ab'.repeat(32), sequence: l, ledgerCloseTime: String(times[l - OLDEST]), headerXdr: '', metadataXdr: '' }] };
        break;
      }
      case 'getNetwork':
        result = { passphrase: 'Test SDF Network ; September 2015', protocolVersion: 23 };
        break;
      case 'getHealth':
        result = { status: 'healthy', latestLedger: LATEST, oldestLedger: OLDEST, ledgerRetentionWindow: COUNT };
        break;
      case 'getEvents':
        result = { events, cursor: 'end', latestLedger: LATEST, oldestLedger: OLDEST };
        break;
      default:
        result = null;
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    times,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('rpcLedgerCloseTimes reads the window and close times from getLedgers', async () => {
  const node = await fakeRpc();
  try {
    const source = rpcLedgerCloseTimes({ rpcUrl: node.url, retry: { attempts: 1 } });
    const bounds = await source.bounds();
    assert.deepEqual(bounds, {
      oldest: { ledger: OLDEST, closeTime: node.times[0] },
      latest: { ledger: LATEST, closeTime: node.times[COUNT - 1] },
    });
    assert.equal(await source.closeTime(OLDEST + 10), node.times[10]);
    const found = await findStartLedger(source, new Date((node.times[54_321] - 2) * 1000));
    assert.equal(found.ledger, OLDEST + 54_321);
    const ledgerCalls = node.requests.filter((r) => r.method === 'getLedgers');
    assert.ok(ledgerCalls.every((r) => r.params.pagination.limit === 1), 'one ledger per call: each carries its full metadata');
    assert.ok(ledgerCalls.length <= Math.ceil(Math.log2(COUNT)) + 3, `${ledgerCalls.length} getLedgers calls`);
  } finally {
    await node.close();
  }
});

// ── the standalone CLI ────────────────────────────────────────────────────────

const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const CONTRACT = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const run = promisify(execFile);

async function cli(args) {
  try {
    const { stdout, stderr } = await run('node', [BIN, ...args], {
      env: { ...process.env, LENS_CONTRACT_IDS: '', LENS_RPC_HEADERS: '', LENS_START_DATE: '' },
      timeout: 30_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

test('soroban-lens-ingest --start-date starts the stream at the ledger it finds', async () => {
  // One event in the found ledger, so --once has a page to finish on.
  const ledger = OLDEST + 80_000;
  const event = {
    type: 'contract', ledger, ledgerClosedAt: '2026-12-19T13:20:00Z', contractId: CONTRACT,
    id: `${String(ledger * 4096).padStart(19, '0')}-0000000001`, topic: ['AAAADwAAAAh0cmFuc2Zlcg=='],
    value: 'AAAAAQ==', inSuccessfulContractCall: true, txHash: 'ab'.repeat(32), transactionIndex: 1, operationIndex: 0,
  };
  const node = await fakeRpc({ events: [event] });
  try {
    const target = node.times[80_000] - 1;
    const date = new Date(target * 1000).toISOString().replace('.000Z', 'Z');
    const { code, stderr } = await cli(['-c', CONTRACT, '--rpc-url', node.url, '--start-date', date, '--no-resume', '--once']);
    assert.equal(code, 0, stderr);
    assert.match(stderr, new RegExp(`start date ${date} is ledger ${OLDEST + 80_000} `));
    const firstRead = node.requests.find((r) => r.method === 'getEvents');
    assert.equal(firstRead.params.startLedger, OLDEST + 80_000);
    const ledgerCalls = node.requests.filter((r) => r.method === 'getLedgers').length;
    assert.ok(ledgerCalls <= Math.ceil(Math.log2(COUNT)) + 2, `${ledgerCalls} getLedgers calls`);
  } finally {
    await node.close();
  }
});

test('soroban-lens-ingest refuses a bad --start-date, one before retention, or one with --start-ledger', async () => {
  const node = await fakeRpc();
  try {
    const cases = [
      [['--start-date', 'last tuesday'], /ISO 8601/],
      [['--start-date', '2026-03-01', '--start-ledger', '100'], /either --start-date or --start-ledger/],
      [['--start-date', '2026-01-01'], /before this RPC node's retention: its oldest ledger is 6000000/],
    ];
    for (const [flags, message] of cases) {
      const { code, stderr } = await cli(['-c', CONTRACT, '--rpc-url', node.url, '--no-resume', '--once', ...flags]);
      assert.equal(code, 2, flags.join(' '));
      assert.match(stderr, message);
    }
    assert.equal(node.requests.filter((r) => r.method === 'getEvents').length, 0, 'nothing was read');
  } finally {
    await node.close();
  }
});
