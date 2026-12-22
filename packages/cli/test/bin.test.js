import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteEventStore } from '@soroban-lens/store';

const run = promisify(execFile);
const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
// seed's default fixture path is relative; run from the repo root so it resolves
// the same way it would for a real user, regardless of the test runner's own cwd.
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

/**
 * Invoke `lens` as a real subprocess.
 *
 * A regression this file guards specifically: `main()` calls `process.exit()`
 * and is not exported, so testing its argument parsing means actually
 * spawning the binary rather than calling an internal function directly.
 */
async function cli(args, options = {}) {
  try {
    const { stdout, stderr } = await run('node', [BIN, ...args], { timeout: 20_000, cwd: REPO_ROOT, ...options });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

// ── regression: allowPositionals: false broke every subcommand taking one ────

test('lens completion <shell> does not crash on the positional argument', async () => {
  // Broke before this fix: parseArgs was called with allowPositionals: false
  // on the very same args array a positional shell name was read from, so
  // parseArgs threw ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL before the switch
  // statement ever ran.
  for (const shell of ['bash', 'zsh', 'fish']) {
    const { code, stdout } = await cli(['completion', shell]);
    assert.equal(code, 0, `completion ${shell}`);
    assert.ok(stdout.length > 0);
  }
});

test('lens completion with no shell argument defaults to bash rather than crashing', async () => {
  const { code, stdout } = await cli(['completion']);
  assert.equal(code, 0);
  assert.match(stdout, /_lens_completions/);
});

// ── #37 lens export / lens import ────────────────────────────────────────────

test('export then import round-trips through a real subprocess invocation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-cli-snap-'));
  const dbPath = join(dir, 'source.db');
  const snapshotPath = join(dir, 'snap.ndjson');
  const targetPath = join(dir, 'target.db');

  const seeded = await cli(['seed', '--db', dbPath]);
  assert.equal(seeded.code, 0, seeded.stderr);

  const exported = await cli(['export', '--db', dbPath, snapshotPath]);
  assert.equal(exported.code, 0, exported.stderr);
  assert.match(exported.stderr, /exported 60 event\(s\)/);

  const contents = await readFile(snapshotPath, 'utf8');
  assert.equal(contents.trim().split('\n').length, 60);

  const imported = await cli(['import', '--db', targetPath, snapshotPath]);
  assert.equal(imported.code, 0, imported.stderr);
  assert.match(imported.stderr, /imported 60 new event\(s\)/);

  const stats = await cli(['stats', '--db', targetPath]);
  assert.equal(JSON.parse(stats.stdout).eventCount, 60);

  await rm(dir, { recursive: true, force: true });
});

test('lens stats reports a decode error count and points at lens redecode (#160)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-cli-stats-'));
  const dbPath = join(dir, 'lens.db');
  try {
    assert.equal((await cli(['seed', '--db', dbPath])).code, 0);

    // A stored row whose decode failed — the case the hint exists for.
    const store = new SqliteEventStore({ path: dbPath });
    const any = (await store.queryEvents({ limit: 1 })).events[0];
    await store.insertDecoded([{ ...any, id: 'decode-error-row', decodeError: 'synthetic' }]);
    await store.close();

    const { code, stdout, stderr } = await cli(['stats', '--db', dbPath]);
    assert.equal(code, 0, stderr);
    assert.equal(JSON.parse(stdout).decodeErrorCount, 1);
    assert.match(stderr, /redecode/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('lens store export --ndjson and store import round-trip on the fixture (#423 #424)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-cli-store-'));
  const dbPath = join(dir, 'source.db');
  const snapshotPath = join(dir, 'out.ndjson');
  const targetPath = join(dir, 'target.db');
  try {
    const seeded = await cli(['seed', '--db', dbPath]);
    assert.equal(seeded.code, 0, seeded.stderr);

    // Export via `lens store export --ndjson` to a file (acceptance: fixture + contract/ledger filters).
    const exported = await cli(['store', 'export', '--ndjson', '--db', dbPath, '-c', SAC, snapshotPath]);
    assert.equal(exported.code, 0, exported.stderr);
    assert.match(exported.stderr, /exported \d+ event\(s\)/);

    const lines = (await readFile(snapshotPath, 'utf8')).trim().split('\n').filter(Boolean);
    assert.ok(lines.length > 0);
    const events = lines.map((l) => JSON.parse(l));
    assert.ok(events.every((e) => e.contractId === SAC));

    // Round-trip import.
    const imported = await cli(['store', 'import', '--db', targetPath, snapshotPath]);
    assert.equal(imported.code, 0, imported.stderr);
    const m = imported.stderr.match(/imported (\d+) new event\(s\)/);
    assert.ok(m);
    assert.equal(Number(m[1]), events.length);

    // Idempotent: importing again skips duplicates.
    const imported2 = await cli(['store', 'import', '--db', targetPath, snapshotPath]);
    assert.equal(imported2.code, 0, imported2.stderr);
    assert.match(imported2.stderr, /imported 0 new event\(s\)/);

    // Malformed line reports line number.
    const badPath = join(dir, 'bad.ndjson');
    await (await import('node:fs/promises')).writeFile(badPath, lines[0] + '\n{not json\n', 'utf8');
    const bad = await cli(['store', 'import', '--db', join(dir, 'bad.db'), badPath]);
    assert.notEqual(bad.code, 0);
    assert.match(bad.stderr, /invalid NDJSON/);
    assert.match(bad.stderr, /:2:/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('export -c writes only that contract, and the subset re-imports (#155)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-cli-snap-'));
  const dbPath = join(dir, 'source.db');
  const snapshotPath = join(dir, 'subset.ndjson');
  const targetPath = join(dir, 'target.db');
  try {
    assert.equal((await cli(['seed', '--db', dbPath])).code, 0);

    const exported = await cli(['export', '--db', dbPath, '-c', SAC, snapshotPath]);
    assert.equal(exported.code, 0, exported.stderr);
    const events = (await readFile(snapshotPath, 'utf8'))
      .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(events.length > 0 && events.length < 60, `subset has ${events.length} events`);
    assert.ok(events.every((e) => e.contractId === SAC));

    // Ledger range composes with -c and bounds inclusively.
    const rangedPath = join(dir, 'ranged.ndjson');
    const ranged = await cli(['export', '--db', dbPath, '-c', SAC,
      '--from-ledger', '1', '--to-ledger', '2', rangedPath]);
    assert.equal(ranged.code, 0, ranged.stderr);
    const revents = (await readFile(rangedPath, 'utf8'))
      .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(revents.every((e) => e.contractId === SAC && e.ledger >= 1 && e.ledger <= 2));

    // And a malformed id is a usage error, not an empty file.
    const bad = await cli(['export', '--db', dbPath, '-c', 'not-an-id', join(dir, 'x.ndjson')]);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /not a contract id/);

    // The subset snapshot re-imports into an empty database intact.
    const imported = await cli(['import', '--db', targetPath, snapshotPath]);
    assert.equal(imported.code, 0, imported.stderr);
    const stats = await cli(['stats', '--db', targetPath]);
    assert.equal(JSON.parse(stats.stdout).eventCount, events.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('export requires a destination path', async () => {
  const { code, stderr } = await cli(['export', '--db', ':memory:']);
  assert.equal(code, 2);
  assert.match(stderr, /requires a destination path/);
});

test('import requires a source path', async () => {
  const { code, stderr } = await cli(['import', '--db', ':memory:']);
  assert.equal(code, 2);
  assert.match(stderr, /requires a source path/);
});

test('the destination path can come before or after --db — positionals are not order-dependent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-cli-snap-'));
  const dbPath = join(dir, 'source.db');
  const snapshotPath = join(dir, 'snap.ndjson');

  await cli(['seed', '--db', dbPath]);
  // Path first, then the flag — the order lens completion's own examples use.
  const a = await cli(['export', snapshotPath, '--db', dbPath]);
  assert.equal(a.code, 0, a.stderr);

  await rm(dir, { recursive: true, force: true });
});

// ── #360 --dry-run

/**
 * A fake Soroban RPC answering the calls the indexer makes: getHealth,
 * getNetwork, getLatestLedger and getEvents. getEvents returns one fixed
 * page of one event and then an empty page, so --once finishes after one
 * poll without any real network.
 */
async function fakeIndexRpc(event) {
  const { createServer } = await import('node:http');
  let served = 0;
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { method, id } = JSON.parse(body);
    response.setHeader('content-type', 'application/json');
    let result;
    if (method === 'getHealth') {
      result = { status: 'healthy', latestLedger: 10, oldestLedger: 1, ledgerRetentionWindow: 9 };
    } else if (method === 'getNetwork') {
      result = { passphrase: 'Test SDF Network ; September 2015', protocolVersion: 23, friendbotUrl: '' };
    } else if (method === 'getLatestLedger') {
      result = { id: 'x', sequence: 10, protocolVersion: 23, closeTime: String(Math.floor(Date.now() / 1000)) };
    } else if (method === 'getEvents') {
      // One page of one event, then an empty page: --once sees the short page and stops.
      if (served === 0) {
        served = 1;
        result = { events: [event], cursor: 'c1', latestLedger: 10, oldestLedger: 1 };
      } else {
        result = { events: [], cursor: 'c1', latestLedger: 10, oldestLedger: 1 };
      }
    } else {
      throw new Error(`fakeIndexRpc: unhandled method ${method}`);
    }
    response.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => server.close(r)),
  };
}

const ONE_EVENT = {
  id: '0000000000000000001-0000000000',
  type: 'contract',
  ledger: 5,
  ledgerClosedAt: '2026-09-15T19:22:52Z',
  contractId: SAC,
  topic: ['AAAADwAAAAh0cmFuc2Zlcg=='],
  value: 'AAAACgAAAAAAAAAAAAAAAAAAAGQ=',
  txHash: 'a'.repeat(64),
  transactionIndex: 0,
  operationIndex: 0,
  inSuccessfulContractCall: true,
};

test('--dry-run: store has no rows after a dry run (#360)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-dry-run-'));
  const dbPath = join(dir, 'lens.db');
  const rpc = await fakeIndexRpc(ONE_EVENT);
  try {
    // Pre-create the database (empty, migrated) so the run has a schema to
    // read against; a dry run must not create any *rows* on top of it.
    const store = new SqliteEventStore({ path: dbPath });
    await store.close();

    const run = await cli([
      'index', '--dry-run', '--once',
      '-c', SAC,
      '--db', dbPath,
      '--rpc-url', rpc.url,
      '--start-ledger', '1',
      '--poll-interval', '10',
    ]);
    assert.equal(run.code, 0, run.stderr);

    // Acceptance criterion: no rows in the store after the dry run.
    const after = new SqliteEventStore({ path: dbPath });
    try {
      assert.equal((await after.getStats()).eventCount, 0, 'dry-run wrote events');
      // Cursors are left as they were — empty.
      assert.deepEqual(await after.listStreamStates(), []);
    } finally {
      await after.close();
    }

    // The summary was printed, and it names the dry-run mode.
    assert.match(run.stderr, /\[dry-run\]/);
    assert.match(run.stderr, /would be new of 1/);
  } finally {
    await rpc.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('--dry-run: documented in the lens help text (#360)', async () => {
  const { code, stdout } = await cli(['index', '--help']);
  assert.equal(code, 0);
  assert.ok(stdout.includes('--dry-run'), 'lens help is missing --dry-run');
});

// ── #87 lens config ──────────────────────────────────────────────────────────

test('lens config reports each setting with the source it came from', async () => {
  const secret = 'super-secret-header-value-1234';
  const { code, stdout, stderr } = await cli(['config', '--db', '/tmp/x.db'], {
    env: {
      ...process.env,
      LENS_NETWORK: 'futurenet',
      LENS_RPC_HEADERS: `Authorization=Bearer ${secret}`,
    },
  });
  assert.equal(code, 0, stderr);

  // --db came from a flag, LENS_NETWORK from the environment.
  assert.match(stdout, /\/tmp\/x\.db/);
  assert.match(stdout, /futurenet/);
  assert.match(stdout, /flag/i);
  assert.match(stdout, /env/i);
  assert.match(stdout, /default/i);

  // Header values are redacted, like everywhere else.
  assert.ok(!stdout.includes(secret), 'secret header value leaked to stdout');
  assert.ok(!stderr.includes(secret), 'secret header value leaked to stderr');
});

// ── #157: a contract's spec per Wasm version ─────────────────────────────────

/** The smallest module `contract.Spec.fromWasm` accepts: a header and a `contractspecv0` section. */
function wasmWithSpec(entriesXdr) {
  const leb = (n) => {
    const out = [];
    do {
      let byte = n & 0x7f;
      n >>>= 7;
      if (n) byte |= 0x80;
      out.push(byte);
    } while (n);
    return Buffer.from(out);
  };
  const name = Buffer.from('contractspecv0');
  const body = Buffer.concat([leb(name.length), name, ...entriesXdr.map((e) => Buffer.from(e, 'base64'))]);
  return Buffer.concat([Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0]), leb(body.length), body]);
}

test('lens spec import --from-ledger records a second Wasm version, and lens spec versions lists both (#157)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-spec-versions-'));
  try {
    const db = join(dir, 'lens.db');
    const specs = JSON.parse(await readFile(join(REPO_ROOT, 'fixtures', 'testnet-specs.json'), 'utf8')).specs;
    const contract = 'CA7FJ4GGN24VDBV544EFKIOKYX6MVOFPU64Z4KAWYP2RAJDFVGOFY5ZA';
    const v1 = join(dir, 'v1.wasm');
    const v2 = join(dir, 'v2.wasm');
    await writeFile(v1, wasmWithSpec(specs.find((s) => s.contractId === contract).entriesXdr));
    await writeFile(v2, wasmWithSpec(specs.find((s) => s.contractId.startsWith('CB25X5IS')).entriesXdr));

    assert.equal((await cli(['spec', 'import', '-c', contract, v1, '--db', db])).code, 0);
    const second = await cli(['spec', 'import', '-c', contract, v2, '--from-ledger', '4695319', '--db', db]);
    assert.equal(second.code, 0, second.stderr);

    const { code, stdout } = await cli(['spec', 'versions', '-c', contract, '--db', db]);
    assert.equal(code, 0);
    const lines = stdout.trim().split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /from ledger 0: Wasm [0-9a-f]{12}… declares 67 event\(s\)/);
    assert.match(lines[1], /from ledger 4695319: Wasm [0-9a-f]{12}… declares 20 event\(s\)/);

    const bad = await cli(['spec', 'import', '-c', contract, v2, '--from-ledger=-5', '--db', db]);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /--from-ledger must be a non-negative integer/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
