import test from 'node:test';
import assert from 'node:assert/strict';
import { FailoverRpcClient, IngestMetrics, DEFAULT_MAX_LAG_LEDGERS } from '../dist/index.js';

const URLS = ['https://a.example/key-a', 'https://b.example', 'https://c.example'];

/**
 * A fake pool: every provider answers `latestLedger` with its own tip and
 * tags the pages it serves, so a test can tell which provider was used.
 */
function fakePool(tips, options = {}) {
  const calls = URLS.map(() => ({ latestLedger: 0, getEvents: 0, health: 0 }));
  const metrics = new IngestMetrics();
  const warnings = [];
  const pool = new FailoverRpcClient({
    rpcUrls: URLS,
    metrics,
    lagCheckMs: 0, // checks are driven by the test
    onWarning: (m) => warnings.push(m),
    createClient: (url) => {
      const i = URLS.indexOf(url);
      return {
        async latestLedger() {
          calls[i].latestLedger++;
          if (tips[i] instanceof Error) throw tips[i];
          return tips[i];
        },
        async health() {
          calls[i].health++;
          return { status: 'healthy', latestLedger: tips[i], oldestLedger: 1, ledgerRetentionWindow: 1 };
        },
        async getEvents() {
          calls[i].getEvents++;
          if (options.failing?.includes(i)) throw new Error(`provider ${i} is down`);
          return { events: [], cursor: `from-${i}`, latestLedger: tips[i], oldestLedger: 1 };
        },
        async getNetwork() { return { passphrase: 'x', protocolVersion: 23 }; },
        async retention() { return { latestLedger: tips[i], oldestLedger: 1 }; },
        async clockSkew() { return {}; },
      };
    },
    ...options.pool,
  });
  return { pool, metrics, warnings, calls };
}

test('a provider 50 ledgers behind the best is warned about, deprioritised and shown on /metrics', async () => {
  // The primary is the stale one: it still answers, just from 50 ledgers ago.
  const tips = [1000, 1050, 1049];
  const { pool, metrics, warnings } = fakePool(tips);
  assert.equal(pool.providerIndex, 0);

  const report = await pool.checkEndpointLag();
  assert.deepEqual(report.map((r) => [r.index, r.latestLedger, r.behind, r.lagging]), [
    [0, 1000, 50, true],
    [1, 1050, 0, false],
    [2, 1049, 1, false],
  ]);
  assert.deepEqual(pool.laggingProviders, [0]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /RPC provider 0 \(a\.example\) is 50 ledgers behind the best \(1050\), over the 10-ledger threshold/);
  assert.doesNotMatch(warnings[0], /key-a/, 'the warning names the host only, never the path');

  // Deprioritised: the pool moved to the first current provider.
  assert.equal(pool.providerIndex, 1);
  assert.equal((await pool.getEvents({ filters: [], startLedger: 1 })).cursor, 'from-1');

  const text = metrics.render();
  assert.match(text, /^lens_rpc_provider_latest_ledger\{index="0"\} 1000$/m);
  assert.match(text, /^lens_rpc_provider_latest_ledger\{index="1"\} 1050$/m);
  assert.match(text, /^lens_rpc_provider_latest_ledger\{index="2"\} 1049$/m);
  assert.match(text, /^lens_rpc_provider_lagging\{index="0"\} 1$/m);
  assert.match(text, /^lens_rpc_provider_lagging\{index="1"\} 0$/m);
  assert.match(text, /^lens_rpc_active_provider\{index="1"\} 1$/m);
});

test('a lagging primary is not switched back to until it catches up, and catching up is logged once', async () => {
  const tips = [1000, 1050, 1049];
  const { pool, warnings, calls } = fakePool(tips, { pool: { recoveryCheckMs: 0 } });
  await pool.checkEndpointLag();
  assert.equal(pool.providerIndex, 1);

  // Primary recovery normally returns to index 0 once it is healthy; not while it lags.
  await pool.getEvents({ filters: [], startLedger: 1 });
  assert.equal(pool.providerIndex, 1);
  assert.equal(calls[0].health, 0, 'no recovery probe against a lagging primary');

  tips[0] = 1052;
  await pool.checkEndpointLag();
  assert.deepEqual(pool.laggingProviders, []);
  assert.equal(warnings.length, 2);
  assert.match(warnings[1], /RPC provider 0 \(a\.example\) has caught up \(ledger 1052, best 1052\)/);
  await pool.checkEndpointLag();
  assert.equal(warnings.length, 2, 'no repeat warnings while nothing changes');

  // With the primary current again, the usual recovery switches back to it.
  await pool.getEvents({ filters: [], startLedger: 1 });
  assert.equal(pool.providerIndex, 0);
});

test('failover skips a lagging provider while a current one exists', async () => {
  const tips = [1050, 1000, 1049];
  const { pool } = fakePool(tips, { failing: [0], pool: { failureThreshold: 1 } });
  await pool.checkEndpointLag();
  assert.deepEqual(pool.laggingProviders, [1]);
  assert.equal(pool.providerIndex, 0, 'the active provider is current, so it stays');

  // Provider 0 fails: the next in order (1) lags, so the pool goes to 2.
  await assert.rejects(pool.getEvents({ filters: [], startLedger: 1 }), /failed over/);
  assert.equal(pool.providerIndex, 2);
});

test('within the threshold nothing is deprioritised; the threshold is configurable', async () => {
  const tips = [1000, 1000 + DEFAULT_MAX_LAG_LEDGERS, 1000];
  const loose = fakePool(tips);
  await loose.pool.checkEndpointLag();
  assert.deepEqual(loose.pool.laggingProviders, [], 'exactly at the threshold is not lagging');
  assert.equal(loose.warnings.length, 0);

  const strict = fakePool(tips, { pool: { maxLagLedgers: 5 } });
  await strict.pool.checkEndpointLag();
  assert.deepEqual(strict.pool.laggingProviders, [0, 2]);
  assert.equal(strict.pool.providerIndex, 1);
});

test('a provider that does not answer keeps its standing and is left to failover', async () => {
  const tips = [1000, 1050, new Error('timeout')];
  const { pool, metrics } = fakePool(tips);
  const report = await pool.checkEndpointLag();
  assert.equal(report[2].latestLedger, undefined);
  assert.equal(report[2].lagging, false);
  assert.doesNotMatch(metrics.render(), /lens_rpc_provider_latest_ledger\{index="2"\}/);
});

test('lag checks run in the background on the configured interval, not before every request', async () => {
  let now = 0;
  const tips = [1000, 1050, 1049];
  const { pool, calls } = fakePool(tips, { pool: { lagCheckMs: 30_000, now: () => now } });
  await pool.getEvents({ filters: [], startLedger: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls[1].latestLedger, 1, 'the first request starts a check');
  now = 10_000;
  await pool.getEvents({ filters: [], startLedger: 1 });
  assert.equal(calls[1].latestLedger, 1, 'not again within the interval');
  now = 30_000;
  await pool.getEvents({ filters: [], startLedger: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls[1].latestLedger, 2);
});

test('a single provider is never compared with itself', async () => {
  const pool = new FailoverRpcClient({
    rpcUrls: ['https://only.example'],
    createClient: () => ({
      async latestLedger() { throw new Error('should not be called'); },
      async getEvents() { return { events: [], cursor: 'c', latestLedger: 1, oldestLedger: 1 }; },
    }),
  });
  await pool.getEvents({ filters: [], startLedger: 1 });
  assert.deepEqual(pool.laggingProviders, []);
});
