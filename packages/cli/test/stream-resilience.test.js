import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventPoller, DEFAULT_POLL_JITTER } from '@soroban-lens/ingest';
import { SqliteEventStore } from '@soroban-lens/store';
import {
  resolveConfig,
  runDoctor,
  pollerOptionsFor,
  recordGap,
  markStreamFailed,
  StoreBackedCursors,
} from '../dist/index.js';

const A = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const B = 'CA6F5E42TCRGPMDXU33WGMXAADPNEKOIZETAWSKYKAWNHESQQ2MTLSCC';
const DEAD_RPC = 'https://rpc.invalid.soroban-lens-test';
const RETENTION = { latestLedger: 4697317, oldestLedger: 4576358 };
const find = (results, name) => results.find((r) => r.name === name);

async function withConfigFile(contents, run) {
  const dir = await mkdtemp(join(tmpdir(), 'lens-cfg-'));
  try {
    const path = join(dir, 'lens.config.json');
    await writeFile(path, JSON.stringify(contents));
    await run(path, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Empty pages for every contract, recording who asked and when. */
function clockedClient(clock, respond = () => ({ events: [] })) {
  return {
    rpcUrl: 'https://soroban-testnet.stellar.org',
    requests: [],
    async retention() { return RETENTION; },
    async getNetwork() { return { passphrase: 'Test SDF Network ; September 2015' }; },
    async getEvents(args) {
      const id = args.filters[0].contractIds?.[0] ?? '*';
      this.requests.push({ id, at: clock.now });
      return { cursor: `c-${id}-${this.requests.length}`, ...RETENTION, ...(await respond(id, args)) };
    },
  };
}

function fakeTime(until) {
  const controller = new AbortController();
  const clock = { now: 0 };
  return {
    clock,
    deps: {
      signal: controller.signal,
      now: () => clock.now,
      sleep: async (ms) => {
        clock.now += ms;
        if (clock.now > until) controller.abort();
      },
    },
  };
}

// ── #347 per-contract pollIntervalMs in lens.config.json ──────────────────────

test('a contract entry can carry its own pollIntervalMs; others fall back to the global (#347)', async () => {
  await withConfigFile(
    { contractIds: [{ id: A, pollIntervalMs: 60_000 }, B], pollIntervalMs: 1500 },
    async (path) => {
      const config = resolveConfig({}, { LENS_CONFIG_FILE: path });
      assert.deepEqual(config.contractIds, [A, B]);
      assert.equal(config.pollIntervalMs, 1500);
      assert.deepEqual(config.streamPollIntervalMs, { [A]: 60_000 });
      assert.equal(config.sources.streamPollIntervalMs, 'file');
      assert.deepEqual(pollerOptionsFor(config).streamPollIntervalMs, { [A]: 60_000 });
    },
  );
});

test('plain string contract ids still work, with no per-contract intervals (#347)', async () => {
  await withConfigFile({ contractIds: [A, B] }, async (path) => {
    const config = resolveConfig({}, { LENS_CONFIG_FILE: path });
    assert.deepEqual(config.contractIds, [A, B]);
    assert.deepEqual(config.streamPollIntervalMs, {});
  });
});

test("a file entry's interval applies when the list comes from the environment, and only to indexed contracts (#347)", async () => {
  await withConfigFile({ contractIds: [{ id: A, pollIntervalMs: 9000 }, { id: B, pollIntervalMs: 3000 }] }, async (path) => {
    const config = resolveConfig({}, { LENS_CONFIG_FILE: path, LENS_CONTRACT_IDS: B });
    assert.deepEqual(config.contractIds, [B]);
    assert.deepEqual(config.streamPollIntervalMs, { [B]: 3000 });
  });
});

test('malformed contract entries are rejected with the entry they are in (#347)', async () => {
  await withConfigFile(
    { contractIds: [A, { id: B, pollIntervalMs: -1 }, { pollIntervalMs: 10 }, { id: A, every: 5 }, 7] },
    async (path) => {
      assert.throws(() => resolveConfig({}, { LENS_CONFIG_FILE: path }), (error) => {
        assert.match(error.message, /"contractIds"\[1\]\.pollIntervalMs must be a non-negative number/);
        assert.match(error.message, /"contractIds"\[2\]\.id must be a string/);
        assert.match(error.message, /"contractIds"\[3\] has unknown key "every"/);
        assert.match(error.message, /"contractIds"\[4\] must be a contract id or an object/);
        return true;
      });
    },
  );
});

test('two streams configured in lens.config.json poll at different rates (#347)', async () => {
  await withConfigFile(
    { contractIds: [A, { id: B, pollIntervalMs: 2000 }], pollIntervalMs: 500, pollMaxIntervalMs: 500, pollJitter: false },
    async (path, dir) => {
      const config = resolveConfig({ startLedger: 4695000, db: join(dir, 'lens.db') }, { LENS_CONFIG_FILE: path });
      const { clock, deps } = fakeTime(8000);
      const client = clockedClient(clock);
      for await (const _ of new EventPoller(pollerOptionsFor(config), { client, ...deps }).stream()) { /* drain */ }
      const at = (id) => client.requests.filter((r) => r.id === id).map((r) => r.at);
      assert.deepEqual(at(B), [0, 2000, 4000, 6000, 8000]);
      assert.equal(at(A).length, 17, `A polls every 500 ms: ${at(A)}`);
    },
  );
});

// ── #346 the jitter option ────────────────────────────────────────────────────

test('jitter is on by default and can be turned off from the env or the file (#346)', async () => {
  const defaults = resolveConfig({}, {});
  assert.equal(defaults.pollJitter, true);
  assert.equal(pollerOptionsFor(defaults).pollJitter, DEFAULT_POLL_JITTER);

  const fromEnv = resolveConfig({}, { LENS_POLL_JITTER: 'false' });
  assert.equal(fromEnv.pollJitter, false);
  assert.equal(pollerOptionsFor(fromEnv).pollJitter, 0);
  assert.equal(fromEnv.sources.pollJitter, 'env');

  await withConfigFile({ pollJitter: false }, async (path) => {
    assert.equal(resolveConfig({}, { LENS_CONFIG_FILE: path }).pollJitter, false);
    assert.equal(resolveConfig({}, { LENS_CONFIG_FILE: path, LENS_POLL_JITTER: 'on' }).pollJitter, true);
  });
});

// ── #352 maxConsecutiveFailures ───────────────────────────────────────────────

test('maxConsecutiveFailures is off by default and set from the env or the file (#352)', async () => {
  assert.equal(resolveConfig({}, {}).maxConsecutiveFailures, 0);
  assert.equal(resolveConfig({}, { LENS_MAX_CONSECUTIVE_FAILURES: '5' }).maxConsecutiveFailures, 5);
  await withConfigFile({ maxConsecutiveFailures: 8 }, async (path) => {
    const config = resolveConfig({}, { LENS_CONFIG_FILE: path });
    assert.equal(config.maxConsecutiveFailures, 8);
    assert.equal(pollerOptionsFor(config).maxConsecutiveFailures, 8);
  });
});

test('a stream stopped after repeated failures is marked failed in the store; its sibling is not (#352)', async () => {
  const store = new SqliteEventStore({ path: ':memory:' });
  const config = resolveConfig(
    { contracts: [A, B], startLedger: 4695000, pollInterval: 100, maxPollInterval: 100, rpcUrl: 'https://soroban-testnet.stellar.org' },
    { LENS_MAX_CONSECUTIVE_FAILURES: '2', LENS_POLL_JITTER: 'off' },
  );
  const { clock, deps } = fakeTime(2000);
  const client = clockedClient(clock, (id) => {
    if (id === A) throw new Error('invalid filter: topic segment is not valid XDR');
    return { events: [] };
  });
  const poller = new EventPoller(pollerOptionsFor(config), {
    client,
    ...deps,
    cursors: new StoreBackedCursors(store),
    onStreamFailed: (failure) => markStreamFailed(store, failure),
  });
  for await (const _ of poller.stream()) { /* drain */ }

  const states = await store.listStreamStates();
  const failed = states.filter((s) => s.failedAt !== undefined);
  assert.equal(failed.length, 1, JSON.stringify(states));
  assert.equal(failed[0].lastError, 'invalid filter: topic segment is not valid XDR');
  const healthy = states.filter((s) => s.failedAt === undefined);
  assert.equal(healthy.length, 1, 'B saved its position and is not failed');
  assert.ok(client.requests.filter((r) => r.id === B).length > 10, 'B kept polling');

  // After a restart the failed stream saves a position again, which clears the mark.
  await new StoreBackedCursors(store).save(failed[0].key, { cursor: 'again', ledger: 4695001, updatedAt: '2026-12-20T00:00:00Z' });
  assert.equal((await store.loadStreamState(failed[0].key)).failedAt, undefined);
  await store.close();
});

// ── #345 lens doctor reports retention gaps ───────────────────────────────────

test('lens doctor reports a recorded retention gap with its ledger range (#345)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-doctor-gap-'));
  try {
    const dbPath = join(dir, 'lens.db');
    const config = resolveConfig({ dataDir: dir, db: dbPath, rpcUrl: DEAD_RPC, contracts: [A] }, {});

    const before = find(await runDoctor(config), 'Ingestion gaps');
    assert.deepEqual({ status: before.status, detail: before.detail }, { status: 'pass', detail: 'none recorded' });

    // The poller found the saved cursor past the node's window, end to end
    // through the same adapter the indexer uses.
    const store = new SqliteEventStore({ path: dbPath });
    const cursors = new StoreBackedCursors(store);
    await cursors.save(`gap:${A}`, { cursor: 'ancient', ledger: 4500000, updatedAt: '2026-12-01T00:00:00Z' });
    let refused = false;
    const client = {
      rpcUrl: DEAD_RPC,
      async retention() { return RETENTION; },
      async getEvents(args) {
        if (args.cursor === 'ancient' && !refused) {
          refused = true;
          throw Object.assign(new Error('cursor must be within the ledger range: 4576358 - 4697317'), { code: -32600 });
        }
        return { events: [], cursor: 'fresh', ...RETENTION };
      },
    };
    const controller = new AbortController();
    for await (const _ of new EventPoller({ contractIds: [A] }, {
      client, cursors, cursorKey: 'gap', signal: controller.signal,
      sleep: async () => controller.abort(),
      onGap: (gap) => recordGap(store, gap),
    }).stream()) { /* drain */ }
    await store.close();

    const check = find(await runDoctor(config), 'Ingestion gaps');
    assert.equal(check.status, 'warn');
    assert.equal(check.detail, `1 open: ledgers 4500001..4576357 (76357 ledgers) on ${A}`);
    assert.match(check.fix, /LENS_ARCHIVE_URL/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('lens doctor passes once every gap was backfilled, and still lists them (#345)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-doctor-gap-'));
  try {
    const dbPath = join(dir, 'lens.db');
    const store = new SqliteEventStore({ path: dbPath });
    await recordGap(store, {
      cursorKey: `gap:${A}`, contractId: A, fromLedger: 100, toLedger: 199,
      detectedAt: '2026-12-01T00:00:00Z', backfilled: true,
    });
    await store.close();
    const config = resolveConfig({ dataDir: dir, db: dbPath, rpcUrl: DEAD_RPC, contracts: [A] }, {});
    const check = find(await runDoctor(config), 'Ingestion gaps');
    assert.equal(check.status, 'pass');
    assert.equal(check.detail, `1 backfilled from the archive: ledgers 100..199 (100 ledgers) on ${A}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
