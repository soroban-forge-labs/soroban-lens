import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { StrKey } from '@stellar/stellar-sdk';
import {
  EventPoller,
  IngestMetrics,
  LensRpcClient,
  MemoryCursorStore,
  TokenBucket,
  parseMaxRequestsPerSecond,
} from '../dist/index.js';

/** A fake clock: sleeping advances it, so the bucket's waits cost no real time. */
function fakeTime() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms) => {
      await Promise.resolve();
      now += ms;
    },
  };
}

/** Most requests in any half-open one-second window [t, t + 1000). */
function busiestSecond(times) {
  const sorted = [...times].sort((a, b) => a - b);
  let max = 0;
  for (let i = 0, j = 0; i < sorted.length; i++) {
    while (sorted[i] - sorted[j] >= 1000) j++;
    max = Math.max(max, i - j + 1);
  }
  return max;
}

// ── #348 shared requests-per-second cap ───────────────────────────────────────

test('20 streams through one 5 rps bucket never exceed 5 requests in any second', async () => {
  const time = fakeTime();
  const bucket = new TokenBucket({ ratePerSecond: 5, ...time });
  const sent = [];
  // Each stream asks for its next page as soon as the last one returns.
  await Promise.all(Array.from({ length: 20 }, async () => {
    for (let page = 0; page < 5; page++) {
      await bucket.take();
      sent.push(time.now());
    }
  }));

  assert.equal(sent.length, 100, 'every request went through: streams wait, they do not fail');
  assert.ok(busiestSecond(sent) <= 5, `busiest second held ${busiestSecond(sent)} requests`);
  // And the cap is used, not merely respected: 100 requests at 5 rps take ~20s.
  assert.ok(time.now() >= 19_800 && time.now() <= 20_000, `took ${time.now()}ms`);
});

test('20 poller streams through one rate-limited client stay under 5 rps, with the wait on /metrics', async () => {
  const time = fakeTime();
  const bucket = new TokenBucket({ ratePerSecond: 5, ...time });
  const metrics = new IngestMetrics();
  const contracts = Array.from({ length: 20 }, (_, i) => StrKey.encodeContract(Buffer.alloc(32, i + 1)));
  const sent = [];
  // The poller's client goes through the bucket exactly as LensRpcClient does.
  const client = {
    rpcUrl: 'https://rpc.example',
    async retention() { return { latestLedger: 200, oldestLedger: 1 }; },
    async getEvents() {
      metrics.rpcRateLimitWait((await bucket.take()) / 1000);
      sent.push(time.now());
      return { events: [], cursor: `c${sent.length}`, latestLedger: 200, oldestLedger: 1 };
    },
  };
  const abort = new AbortController();
  let rounds = 0;
  const poller = new EventPoller({ contractIds: contracts, startLedger: 100 }, {
    client, metrics, cursors: new MemoryCursorStore(), signal: abort.signal,
    sleep: async () => { if (++rounds >= 3) abort.abort(); },
  });
  for await (const _ of poller.stream()) { /* empty pages are never yielded */ }

  assert.equal(sent.length, 60, 'three rounds of 20 streams');
  assert.ok(busiestSecond(sent) <= 5, `busiest second held ${busiestSecond(sent)} requests`);
  const text = metrics.render();
  const waits = Number(text.match(/^lens_rpc_rate_limit_waits_total (\d+)$/m)?.[1]);
  const seconds = Number(text.match(/^lens_rpc_rate_limit_wait_seconds_total ([\d.]+)$/m)?.[1]);
  assert.equal(waits, 59, 'only the first request got a token at once');
  assert.ok(seconds > 0, 'waiting time is exposed');
});

test('a bucket refills while idle, up to its burst', async () => {
  const time = fakeTime();
  const bucket = new TokenBucket({ ratePerSecond: 2, burst: 3, ...time });
  assert.deepEqual([await bucket.take(), await bucket.take(), await bucket.take()], [0, 0, 0]);
  assert.equal(await bucket.take(), 500);
  await time.sleep(10_000);
  // Ten idle seconds refill only up to the burst of 3.
  assert.deepEqual([await bucket.take(), await bucket.take(), await bucket.take()], [0, 0, 0]);
  assert.equal(await bucket.take(), 500);
});

test('waiters are served in arrival order and report time spent queued', async () => {
  const time = fakeTime();
  const bucket = new TokenBucket({ ratePerSecond: 4, ...time });
  const order = [];
  const waits = await Promise.all([0, 1, 2, 3].map(async (i) => {
    const waited = await bucket.take();
    order.push(i);
    return waited;
  }));
  assert.deepEqual(order, [0, 1, 2, 3]);
  assert.deepEqual(waits, [0, 250, 500, 750]);
});

test('invalid limits are rejected; unset means no limit', () => {
  assert.equal(parseMaxRequestsPerSecond(undefined), undefined);
  assert.equal(parseMaxRequestsPerSecond(''), undefined);
  assert.equal(parseMaxRequestsPerSecond('2.5'), 2.5);
  for (const bad of ['0', '-1', 'abc', 'Infinity']) {
    assert.throws(() => parseMaxRequestsPerSecond(bad), RangeError, bad);
  }
  assert.throws(() => new TokenBucket({ ratePerSecond: 5, burst: 0 }), RangeError);
});

test('LensRpcClient waits on its limiter before each attempt, outside the request duration', async () => {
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
  const metrics = new IngestMetrics();
  let takes = 0;
  const rateLimiter = { take: async () => (takes++, 1500) };
  const client = new LensRpcClient({ rpcUrl: `http://127.0.0.1:${server.address().port}`, metrics, rateLimiter });
  try {
    await client.getEvents({ filters: [], startLedger: 10 });
    await client.getEvents({ filters: [], startLedger: 10 });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(takes, 2);
  const text = metrics.render();
  assert.match(text, /^lens_rpc_rate_limit_waits_total 2$/m);
  assert.match(text, /^lens_rpc_rate_limit_wait_seconds_total 3$/m);
  // The 1.5s "wait" is not in the request's own duration.
  const sum = Number(text.match(/lens_rpc_request_duration_seconds_sum\{method="getEvents",[^}]*\} ([\d.e-]+)/)[1]);
  assert.ok(sum < 1, `request duration ${sum}s excludes the limiter wait`);
});
