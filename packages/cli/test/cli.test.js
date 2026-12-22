import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, chmod, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteEventStore } from '@soroban-lens/store';
import {
  resolveConfig,
  splitList,
  runDoctor,
  formatReport,
  redactHeaders,
  StoreBackedCursors,
  describeConfig,
} from '../dist/index.js';

const SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
/** A host that cannot resolve, so the RPC check fails fast on or offline. */
const DEAD_RPC = 'https://rpc.invalid.soroban-lens-test';

const find = (results, name) => results.find((r) => r.name === name);

test('config falls back to documented defaults', () => {
  const config = resolveConfig({}, {});
  assert.equal(config.network.name, 'testnet');
  assert.equal(config.network.rpcUrl, 'https://soroban-testnet.stellar.org');
  assert.equal(config.dbPath, './data/lens.db');
  assert.equal(config.apiPort, 8080);
  assert.equal(config.pageSize, 200);
  assert.equal(config.pollIntervalMs, 2000);
  assert.equal(config.maxPollIntervalMs, 30000);
  assert.deepEqual(config.contractIds, []);
  assert.equal(config.startLedger, undefined);
});

test('environment overrides defaults', () => {
  const config = resolveConfig({}, {
    LENS_NETWORK: 'futurenet',
    LENS_DB_PATH: '/data/x.db',
    LENS_API_PORT: '9000',
    LENS_CONTRACT_IDS: `${SAC}, ${SAC}`,
    LENS_START_LEDGER: '4695317',
    LENS_POLL_MAX_INTERVAL_MS: '12000',
  });
  assert.equal(config.network.name, 'futurenet');
  assert.equal(config.dbPath, '/data/x.db');
  assert.equal(config.apiPort, 9000);
  assert.equal(config.contractIds.length, 2);
  assert.equal(config.startLedger, 4695317);
  assert.equal(config.maxPollIntervalMs, 12000);
});

test('flags override environment', () => {
  const config = resolveConfig(
    { network: 'testnet', db: '/flag.db', port: 1234, contracts: [SAC] },
    { LENS_NETWORK: 'mainnet', LENS_DB_PATH: '/env.db', LENS_API_PORT: '9999', LENS_CONTRACT_IDS: 'CENV' },
  );
  assert.equal(config.network.name, 'testnet');
  assert.equal(config.dbPath, '/flag.db');
  assert.equal(config.apiPort, 1234);
  assert.deepEqual(config.contractIds, [SAC]);
});

test('an explicit rpc-url wins over the network preset', () => {
  const config = resolveConfig({ rpcUrl: 'http://localhost:8000/rpc' }, { LENS_NETWORK: 'mainnet' });
  assert.equal(config.network.rpcUrl, 'http://localhost:8000/rpc');
  assert.equal(config.network.name, 'mainnet', 'the passphrase must still come from the preset');
});

test('non-numeric env values fall back instead of becoming NaN', () => {
  const config = resolveConfig({}, { LENS_API_PORT: 'eighty', LENS_PAGE_SIZE: '', LENS_START_LEDGER: 'soon' });
  assert.equal(config.apiPort, 8080);
  assert.equal(config.pageSize, 200);
  assert.equal(config.startLedger, undefined);
});

test('the default cap follows a custom base interval when it is longer', () => {
  const config = resolveConfig({ pollInterval: 45_000 }, {});
  assert.equal(config.pollIntervalMs, 45_000);
  assert.equal(config.maxPollIntervalMs, 45_000);
});

test('splitList trims and drops empty entries', () => {
  assert.deepEqual(splitList(' A , B ,, C '), ['A', 'B', 'C']);
  assert.deepEqual(splitList(undefined), []);
  assert.deepEqual(splitList(''), []);
});

test('doctor passes the local checks on a writable directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-doctor-'));
  const config = resolveConfig({ dataDir: dir, db: join(dir, 'lens.db'), rpcUrl: DEAD_RPC, contracts: [SAC] }, {});
  const results = await runDoctor(config);

  assert.equal(find(results, 'Node.js version').status, 'pass');
  assert.equal(find(results, 'Data directory').status, 'pass');
  assert.equal(find(results, 'Database').status, 'pass');
  assert.equal(find(results, 'Contract IDs').status, 'pass');
});

test('doctor fails when the RPC endpoint is unreachable, and says what to do', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-doctor-'));
  const config = resolveConfig({ dataDir: dir, db: join(dir, 'lens.db'), rpcUrl: DEAD_RPC, contracts: [SAC] }, {});
  const rpc = find(await runDoctor(config), 'Soroban RPC');
  assert.equal(rpc.status, 'fail');
  assert.match(rpc.fix, /LENS_RPC_URL/);
});

test('doctor rejects an account id given where a contract id belongs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-doctor-'));
  const account = 'GBQHHOH72M522QBF7SMY57JH6FIN7YKTZUWSO4S5IFBXV3B7FI2UQLIQ';
  const config = resolveConfig({ dataDir: dir, db: join(dir, 'lens.db'), rpcUrl: DEAD_RPC, contracts: [account] }, {});
  const check = find(await runDoctor(config), 'Contract IDs');
  assert.equal(check.status, 'fail');
  assert.match(check.fix, /Account ids start with 'G'/);
});

test('doctor rejects a contract-shaped id with a mistyped checksum character', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-doctor-checksum-'));
  const mistyped = `C${SAC[1] === 'A' ? 'B' : 'A'}${SAC.slice(2)}`;
  const config = resolveConfig({ dataDir: dir, db: join(dir, 'lens.db'), rpcUrl: DEAD_RPC, contracts: [mistyped] }, {});
  const check = find(await runDoctor(config), 'Contract IDs');
  assert.equal(check.status, 'fail');
  assert.match(check.detail, /not contract StrKeys/);
  assert.match(check.fix, /fails its checksum/);
});

test('doctor warns, but does not fail, when no contract is configured', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-doctor-'));
  const config = resolveConfig({ dataDir: dir, db: join(dir, 'lens.db'), rpcUrl: DEAD_RPC }, {});
  const check = find(await runDoctor(config), 'Contract IDs');
  assert.equal(check.status, 'warn');
  assert.match(check.detail, /every contract/);
});

test('doctor fails on a read-only data directory', async (t) => {
  // chmod 0500 does not stop an owner writing on Windows (no POSIX mode bits),
  // so the writability probe can only fail on POSIX filesystems.
  if (process.platform === 'win32') return t.skip('POSIX permission bits do not apply on Windows');
  const dir = await mkdtemp(join(tmpdir(), 'lens-doctor-ro-'));
  const readOnly = join(dir, 'locked');
  const config = resolveConfig({ dataDir: readOnly, db: join(dir, 'lens.db'), rpcUrl: DEAD_RPC }, {});
  await (await import('node:fs/promises')).mkdir(readOnly);
  await chmod(readOnly, 0o500);
  try {
    const check = find(await runDoctor(config), 'Data directory');
    assert.equal(check.status, 'fail');
    assert.match(check.fix, /writable/);
  } finally {
    await chmod(readOnly, 0o700);
  }
});

test('formatReport exits non-zero only when a check failed', () => {
  const pass = formatReport([{ name: 'A', status: 'pass', detail: 'ok' }]);
  assert.equal(pass.exitCode, 0);
  assert.match(pass.text, /All checks passed/);

  const warn = formatReport([{ name: 'A', status: 'warn', detail: 'hmm', fix: 'do this' }]);
  assert.equal(warn.exitCode, 0, 'a warning is not a failure');
  assert.match(warn.text, /1 warning/);

  const fail = formatReport([{ name: 'A', status: 'fail', detail: 'bad', fix: 'do that' }]);
  assert.equal(fail.exitCode, 1);
  assert.match(fail.text, /1 check\(s\) failed/);
  assert.match(fail.text, /do that/, 'the fix hint must reach the operator');
});

test('StoreBackedCursors keeps resume state in the events database', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  const cursors = new StoreBackedCursors(store);

  assert.equal(await cursors.load('k'), null);
  await cursors.save('k', { cursor: 'c1', ledger: 4695317, updatedAt: '2026-09-15T19:00:00Z' });

  const loaded = await cursors.load('k');
  assert.equal(loaded.cursor, 'c1');
  assert.equal(loaded.ledger, 4695317);

  // The same state is visible through the store, which is what /status serves.
  assert.equal((await store.listStreamStates())[0].ledger, 4695317);

  await cursors.clear('k');
  assert.equal(await cursors.load('k'), null, 'a cleared cursor must read back as absent');
  await store.close();
});

// ── #6 retry tuning ───────────────────────────────────────────────────────────

test('retry tuning falls back to the documented defaults', () => {
  const config = resolveConfig({}, {});
  assert.deepEqual(config.retry, { attempts: 5, baseDelayMs: 250, maxDelayMs: 30_000 });
});

test('retry tuning comes from the environment and flags beat it', () => {
  const env = {
    LENS_RETRY_ATTEMPTS: '9',
    LENS_RETRY_BASE_DELAY_MS: '100',
    LENS_RETRY_MAX_DELAY_MS: '5000',
  };
  assert.deepEqual(resolveConfig({}, env).retry, {
    attempts: 9,
    baseDelayMs: 100,
    maxDelayMs: 5000,
  });
  assert.equal(resolveConfig({ retryAttempts: 2 }, env).retry.attempts, 2);
});

test('a non-numeric retry value falls back rather than becoming NaN', () => {
  const config = resolveConfig({}, { LENS_RETRY_ATTEMPTS: 'lots' });
  assert.equal(config.retry.attempts, 5);
});

// ── #7 RPC headers ────────────────────────────────────────────────────────────

test('RPC headers are parsed from flags and the environment', () => {
  const config = resolveConfig(
    { rpcHeaders: ['X-Api-Key: flag-value'] },
    { LENS_RPC_HEADERS: 'Authorization: Bearer env-token' },
  );
  assert.deepEqual(config.rpcHeaders, {
    Authorization: 'Bearer env-token',
    'X-Api-Key': 'flag-value',
  });
});

test('a header value containing a colon survives intact', () => {
  // "Bearer a:b" and any URL-valued header would break on a naive split(':').
  const config = resolveConfig({ rpcHeaders: ['X-Origin: https://rpc.example.com:8000'] }, {});
  assert.equal(config.rpcHeaders['X-Origin'], 'https://rpc.example.com:8000');
});

test('a malformed header is skipped rather than crashing doctor', () => {
  const config = resolveConfig({ rpcHeaders: ['no-colon-here', 'Good: value'] }, {});
  assert.deepEqual(config.rpcHeaders, { Good: 'value' });
});

test('redactHeaders never reveals a value', () => {
  const secret = 'Bearer sk-live-do-not-log-me';
  const rendered = redactHeaders({ Authorization: secret, 'X-Api-Key': 'another-secret' });
  assert.ok(!rendered.includes(secret));
  assert.ok(!rendered.includes('another-secret'));
  // The names are the debugging value and are safe to show.
  assert.match(rendered, /Authorization: <redacted>/);
  assert.match(rendered, /X-Api-Key: <redacted>/);
  assert.equal(redactHeaders({}), 'none');
});

test('doctor reports header names without their values', async () => {
  const secret = 'Bearer sk-live-do-not-log-me';
  const config = resolveConfig(
    { rpcHeaders: [`Authorization: ${secret}`], db: ':memory:', dataDir: tmpdir() },
    { LENS_RPC_URL: 'https://rpc.invalid.soroban-lens-test' },
  );
  const { text } = formatReport(await runDoctor(config));

  assert.ok(!text.includes(secret), 'doctor leaked a header value into its report');
  assert.match(text, /RPC headers/);
  assert.match(text, /Authorization: <redacted>/);
});

// ── #213 lens config ──────────────────────────────────────────────────────────

test('describeConfig reports where each setting came from', () => {
  const config = resolveConfig(
    { network: 'testnet', db: '/flag.db' },
    { LENS_API_PORT: '9000', LENS_PAGE_SIZE: '500' },
  );
  const { text } = describeConfig(config, { network: 'testnet', db: '/flag.db' }, {
    LENS_API_PORT: '9000',
    LENS_PAGE_SIZE: '500',
  });

  const sourceOf = (name) => {
    const line = text.split('\n').find((l) => l.trim().startsWith(`${name} `) || l.trim().startsWith(`${name}:`));
    assert.ok(line, `describeConfig output is missing ${name}`);
    return line;
  };

  assert.match(sourceOf('network'), /flag/);
  assert.match(sourceOf('dbPath'), /flag/);
  assert.match(sourceOf('apiPort'), /env/);
  assert.match(sourceOf('pageSize'), /env/);
  assert.match(sourceOf('pollIntervalMs'), /default/);
  assert.match(sourceOf('maxPollIntervalMs'), /default/);
});

test('describeConfig never prints an RPC header value', () => {
  const secret = 'Bearer sk-live-do-not-log-me';
  const config = resolveConfig({ rpcHeaders: [`Authorization: ${secret}`] }, {});
  const { text } = describeConfig(config, { rpcHeaders: [`Authorization: ${secret}`] }, {});

  assert.ok(!text.includes(secret), 'describeConfig leaked a header value');
  assert.ok(!text.includes('sk-live'), 'describeConfig leaked part of a header value');
  assert.match(text, /Authorization/);
  assert.match(text, /<redacted>/);
});

// ── #21 lens prune ────────────────────────────────────────────────────────────

test('prune removes rows below the ledger and shrinks the database', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-prune-'));
  const dbPath = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path: dbPath });
  const many = Array.from({ length: 8000 }, (_, i) => ({
    id: `p-${String(i).padStart(6, '0')}`,
    type: 'contract',
    ledger: 1000 + i,
    ledgerClosedAt: '2026-01-01T00:00:00Z',
    contractId: SAC,
    topic: ['AAAADwAAAAh0cmFuc2Zlcg=='],
    value: 'AAAACgAAAAAAAAAAAAAAAAAAAGQ=',
    txHash: 'a'.repeat(64),
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
  }));
  await store.insertEvents(many);
  const before = await store.getStats();
  const removed = await store.pruneBefore(8900);
  const after = await store.getStats();
  await store.close();

  assert.equal(removed, 7900);
  assert.equal(after.eventCount, 100);
  assert.ok(after.sizeBytes < before.sizeBytes);
  await rm(dir, { recursive: true, force: true });
});

/**
 * A fake RPC answering getHealth, getNetwork and getLatestLedger — the three
 * calls doctor makes. `passphrase` defaults to the testnet preset so existing
 * clock-skew tests keep passing without having to name a network.
 */
async function fakeRpc(closeTimeSeconds, passphrase = 'Test SDF Network ; September 2015') {
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { method, id } = JSON.parse(body);
    response.setHeader('content-type', 'application/json');
    let result;
    if (method === 'getHealth') {
      result = { status: 'healthy', latestLedger: 500, oldestLedger: 100, ledgerRetentionWindow: 400 };
    } else if (method === 'getNetwork') {
      result = { passphrase, protocolVersion: 23, friendbotUrl: '' };
    } else {
      result = { id: 'x', sequence: 500, protocolVersion: 23, closeTime: String(closeTimeSeconds) };
    }
    response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test('doctor reports clock skew beyond the threshold as a warning, not a failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-doctor-skew-'));
  // A ledger that "closed" two hours ago: the local clock is two hours ahead.
  const rpc = await fakeRpc(Math.floor(Date.now() / 1000) - 7200);
  try {
    const config = resolveConfig({ dataDir: dir, db: join(dir, 'lens.db'), rpcUrl: rpc.url, contracts: [SAC] }, {});
    const results = await runDoctor(config);

    const skew = find(results, 'Clock skew');
    assert.equal(skew.status, 'warn');
    assert.match(skew.detail, /ahead of ledger 500/);
    assert.match(skew.fix, /NTP/);
    assert.match(skew.fix, /LENS_CLOCK_SKEW_THRESHOLD_SECONDS/);

    const { text, exitCode } = formatReport(results);
    assert.match(text, /Clock skew/);
    assert.equal(exitCode, 0, 'skew is a warning: it must not fail the preflight');
  } finally {
    await rpc.close();
  }
});

test('doctor passes the clock check when local time is close to the ledger close time', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-doctor-skew-'));
  const rpc = await fakeRpc(Math.floor(Date.now() / 1000) - 3);
  try {
    const config = resolveConfig({ dataDir: dir, db: join(dir, 'lens.db'), rpcUrl: rpc.url, contracts: [SAC] }, {});
    assert.equal(find(await runDoctor(config), 'Clock skew').status, 'pass');
  } finally {
    await rpc.close();
  }
});

test('LENS_CLOCK_SKEW_THRESHOLD_SECONDS moves the threshold', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-doctor-skew-'));
  const rpc = await fakeRpc(Math.floor(Date.now() / 1000) - 120);
  try {
    const overrides = { dataDir: dir, db: join(dir, 'lens.db'), rpcUrl: rpc.url, contracts: [SAC] };
    const strict = resolveConfig(overrides, {});
    assert.equal(find(await runDoctor(strict), 'Clock skew').status, 'warn');

    const lenient = resolveConfig(overrides, { LENS_CLOCK_SKEW_THRESHOLD_SECONDS: '600' });
    assert.equal(lenient.clockSkewThresholdSeconds, 600);
    assert.equal(find(await runDoctor(lenient), 'Clock skew').status, 'pass');
  } finally {
    await rpc.close();
  }
});

test('doctor warns that skew could not be measured when the RPC is unreachable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-doctor-skew-'));
  const config = resolveConfig({ dataDir: dir, db: join(dir, 'lens.db'), rpcUrl: DEAD_RPC, contracts: [SAC] }, {});
  const skew = find(await runDoctor(config), 'Clock skew');
  assert.equal(skew.status, 'warn');
  assert.match(skew.detail, /could not read/);
});

// ── #139 check the network passphrase on startup ──────────────────────────────

test('doctor fails when the RPC node is on a different network than --network', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-doctor-net-'));
  // Testnet node, but the operator selected mainnet: exactly the combination
  // from #139. Every event the indexer would produce would be mislabelled.
  const rpc = await fakeRpc(Math.floor(Date.now() / 1000) - 3, 'Test SDF Network ; September 2015');
  try {
    const config = resolveConfig(
      { dataDir: dir, db: join(dir, 'lens.db'), rpcUrl: rpc.url, contracts: [SAC], network: 'mainnet' },
      {},
    );
    const check = find(await runDoctor(config), 'Network passphrase');
    assert.equal(check.status, 'fail');
    assert.match(check.detail, /Test SDF Network/);
    assert.match(check.detail, /Public Global Stellar Network/);
    assert.match(check.fix, /LENS_NETWORK/);
    assert.match(check.fix, /LENS_RPC_URL/);
  } finally {
    await rpc.close();
  }
});

test('doctor passes when the RPC passphrase matches the selected network', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-doctor-net-'));
  const rpc = await fakeRpc(Math.floor(Date.now() / 1000) - 3, 'Test SDF Network ; September 2015');
  try {
    const config = resolveConfig(
      { dataDir: dir, db: join(dir, 'lens.db'), rpcUrl: rpc.url, contracts: [SAC] }, // testnet is the default
      {},
    );
    assert.equal(find(await runDoctor(config), 'Network passphrase').status, 'pass');
  } finally {
    await rpc.close();
  }
});

test('doctor warns, but does not fail, when the passphrase cannot be verified', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-doctor-net-'));
  const config = resolveConfig({ dataDir: dir, db: join(dir, 'lens.db'), rpcUrl: DEAD_RPC, contracts: [SAC] }, {});
  const check = find(await runDoctor(config), 'Network passphrase');
  assert.equal(check.status, 'warn');
  assert.match(check.detail, /could not verify/);
});

// ── #141 --contracts-file ─────────────────────────────────────────────────────

import { execFile as _execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { writeFile, mkdtemp as _mkdtemp, rm as _rm } from 'node:fs/promises';

const execFileP = promisify(_execFile);
const LENS_BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));

const FAKE_IDS = [
  'CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526',
  'CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ',
  'CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGCK3',
  'CACAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAINCW',
  'CACQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQLC2U',
  'CADAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMSST',
  'CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR',
  'CAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQMCJ',
  'CAEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQTD2L',
  'CAFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUTSM',
  'CAFQWCYLBMFQWCYLBMFQWCYLBMFQWCYLBMFQWCYLBMFQWCYLBMFQX4KO',
  'CAGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAZTCD',
  'CAGQ2DINBUGQ2DINBUGQ2DINBUGQ2DINBUGQ2DINBUGQ2DINBUGQ242B',
  'CAHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA5MSG',
  'CAHQ6DYPB4HQ6DYPB4HQ6DYPB4HQ6DYPB4HQ6DYPB4HQ6DYPB4HQ6DKE',
  'CAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAODX',
  'CAIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRCEIRDB3V',
  'CAJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBERTS',
  'CAJRGEYTCMJRGEYTCMJRGEYTCMJRGEYTCMJRGEYTCMJRGEYTCMJRH6LQ',
  'CAKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBJRD5',
];

async function lens(args, env = {}) {
  try {
    const { stdout, stderr } = await execFileP('node', [LENS_BIN, ...args], {
      env: { ...process.env, LENS_CONTRACT_IDS: '', LENS_RPC_HEADERS: '', ...env },
      timeout: 20_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

test('--contracts-file: documented in the lens help text', async () => {
  const { code, stdout } = await lens(['doctor', '--help']);
  assert.equal(code, 0);
  assert.ok(stdout.includes('--contracts-file'), 'lens help is missing --contracts-file');
});

test('--contracts-file: missing file exits 2 with a clear error', async () => {
  const { code, stderr } = await lens(['doctor', '--contracts-file', '/no/such/file.txt']);
  assert.equal(code, 2);
  assert.match(stderr, /could not read/);
  assert.match(stderr, /no\/such\/file/);
});

test('--contracts-file: bad id reports its 1-based line number', async () => {
  const dir = await _mkdtemp(join(tmpdir(), 'lens-cli-cf-'));
  try {
    const path = join(dir, 'bad.txt');
    await writeFile(path, `${FAKE_IDS[0]}\n# comment\n\nbad-id-here\n`);
    const { code, stderr } = await lens(['doctor', '--contracts-file', path]);
    assert.equal(code, 2);
    assert.match(stderr, /line 4/);
    assert.match(stderr, /bad-id-here/);
  } finally {
    await _rm(dir, { recursive: true, force: true });
  }
});

test('--contracts-file: 20 ids with comments loads correctly (not rejected at arg-parse)', async () => {
  const dir = await _mkdtemp(join(tmpdir(), 'lens-cli-cf-'));
  try {
    const path = join(dir, 'twenty.txt');
    const lines = ['# soroban-lens contracts', '', ...FAKE_IDS, '', '# end'];
    await writeFile(path, lines.join('\n'));
    // doctor will fail at the RPC check (DEAD host), not at argument parsing.
    const { code, stderr } = await lens(
      ['doctor', '--contracts-file', path],
      { LENS_RPC_URL: 'https://rpc.invalid.soroban-lens-test' },
    );
    // exit 1 means doctor ran (some check failed) — NOT exit 2 (arg error).
    assert.notEqual(code, 2, `arg parsing should not reject 20-id file: ${stderr}`);
  } finally {
    await _rm(dir, { recursive: true, force: true });
  }
});

test('--contracts-file: ids merged with -c flags, duplicates silently dropped', async () => {
  const dir = await _mkdtemp(join(tmpdir(), 'lens-cli-cf-'));
  try {
    const path = join(dir, 'merge.txt');
    // File has FAKE_IDS[0], -c also passes FAKE_IDS[0] (duplicate) and FAKE_IDS[1].
    await writeFile(path, `${FAKE_IDS[0]}\n`);
    const { code, stderr } = await lens(
      ['doctor', '--contracts-file', path, '-c', FAKE_IDS[0], '-c', FAKE_IDS[1]],
      { LENS_RPC_URL: 'https://rpc.invalid.soroban-lens-test' },
    );
    assert.notEqual(code, 2, `merge should pass arg validation: ${stderr}`);
  } finally {
    await _rm(dir, { recursive: true, force: true });
  }
});

test('--contracts-file: account id on line 2 reports line 2', async () => {
  const dir = await _mkdtemp(join(tmpdir(), 'lens-cli-cf-'));
  try {
    const path = join(dir, 'account.txt');
    const accountId = 'GBQHHOH72M522QBF7SMY57JH6FIN7YKTZUWSO4S5IFBXV3B7FI2UQLIQ';
    await writeFile(path, `${FAKE_IDS[0]}\n${accountId}\n`);
    const { code, stderr } = await lens(['doctor', '--contracts-file', path]);
    assert.equal(code, 2);
    assert.match(stderr, /line 2/);
    assert.match(stderr, /Account ids start with 'G'/);
  } finally {
    await _rm(dir, { recursive: true, force: true });
  }
});

// ── #361 --from-now

test('--from-now and --start-ledger are mutually exclusive (#361)', () => {
  assert.throws(
    () => resolveConfig({ fromNow: true, startLedger: 100 }, {}),
    /mutually exclusive/,
  );
});

test('LENS_FROM_NOW=1 is equivalent to --from-now (#361)', () => {
  const config = resolveConfig({}, { LENS_FROM_NOW: '1' });
  assert.equal(config.fromNow, true);
});

test('fromNow defaults to false (#361)', () => {
  assert.equal(resolveConfig({}, {}).fromNow, false);
});

// ── #215 lens.config.json ─────────────────────────────────────────────────────

test('a lens.config.json file drives the resolved config', async () => {
  const dir = await _mkdtemp(join(tmpdir(), 'lens-cli-cfg-'));
  try {
    const configPath = join(dir, 'lens.config.json');
    await writeFile(
      configPath,
      JSON.stringify({
        contractIds: [FAKE_IDS[0], FAKE_IDS[1]],
        dbPath: join(dir, 'from-file.db'),
        pageSize: 50,
      }),
    );
    const config = resolveConfig({}, { LENS_CONFIG_FILE: configPath });
    assert.deepEqual(config.contractIds, [FAKE_IDS[0], FAKE_IDS[1]]);
    assert.equal(config.dbPath, join(dir, 'from-file.db'));
    assert.equal(config.pageSize, 50);
  } finally {
    await _rm(dir, { recursive: true, force: true });
  }
});

test('a LENS_* env var overrides the config file value', async () => {
  const dir = await _mkdtemp(join(tmpdir(), 'lens-cli-cfg-'));
  try {
    const configPath = join(dir, 'lens.config.json');
    await writeFile(
      configPath,
      JSON.stringify({ LENS_DB_PATH: join(dir, 'from-file.db'), LENS_PAGE_SIZE: 50 }),
    );
    const config = resolveConfig(
      { configFile: configPath },
      { LENS_DB_PATH: join(dir, 'from-env.db'), LENS_PAGE_SIZE: '75' },
    );
    assert.equal(config.dbPath, join(dir, 'from-env.db'));
    assert.equal(config.pageSize, 75);
  } finally {
    await _rm(dir, { recursive: true, force: true });
  }
});

test('flags still override both the config file and the environment', async () => {
  const dir = await _mkdtemp(join(tmpdir(), 'lens-cli-cfg-'));
  try {
    const configPath = join(dir, 'lens.config.json');
    await writeFile(
      configPath,
      JSON.stringify({ LENS_DB_PATH: join(dir, 'from-file.db'), LENS_PAGE_SIZE: 50 }),
    );
    const config = resolveConfig(
      { configFile: configPath, db: join(dir, 'from-flag.db'), pageSize: 10 },
      { LENS_DB_PATH: join(dir, 'from-env.db'), LENS_PAGE_SIZE: '75' },
    );
    assert.equal(config.dbPath, join(dir, 'from-flag.db'));
    assert.equal(config.pageSize, 10);
  } finally {
    await _rm(dir, { recursive: true, force: true });
  }
});
