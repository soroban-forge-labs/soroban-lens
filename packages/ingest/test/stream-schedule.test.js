import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EventPoller,
  MemoryCursorStore,
  RecordedRpcClient,
  RetryExhaustedError,
  DEFAULT_POLL_JITTER,
  jitteredInterval,
} from '../dist/index.js';

const A = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
const B = 'CA6F5E42TCRGPMDXU33WGMXAADPNEKOIZETAWSKYKAWNHESQQ2MTLSCC';
const RETENTION = { latestLedger: 4697317, oldestLedger: 4576358 };

const rawEvent = (ledger, n, contractId = A) => ({
  id: `${String(ledger).padStart(19, '0')}-${String(n).padStart(10, '0')}`,
  type: 'contract',
  ledger,
  ledgerClosedAt: '2026-09-15T19:22:52Z',
  contractId,
  topic: ['AAAADwAAAAh0cmFuc2Zlcg=='],
  value: 'AAAACgAAAAAAAAAAAAAAAAAAAGQ=',
  txHash: 'c7e2ba28f4f4e4ac3fcd7ef0a98d558f7019f4df6b4c5ef3941ca539468a31b5',
  transactionIndex: 0,
  operationIndex: 0,
  inSuccessfulContractCall: true,
});

/** mulberry32: a tiny seeded PRNG, so the jitter spread is reproducible. */
function seeded(seed) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Answers every getEvents with an empty page (or whatever `respond` returns),
 * recording which contract asked and at what scheduler time.
 */
function clockedClient(clock, respond = () => ({ events: [] })) {
  return {
    rpcUrl: 'https://soroban-testnet.stellar.org',
    requests: [],
    async retention() { return RETENTION; },
    async getEvents(args) {
      const id = args.filters[0].contractIds?.[0] ?? '*';
      this.requests.push({ id, at: clock.now, args });
      const page = await respond(id, args);
      return { cursor: `c-${id}-${this.requests.length}`, ...RETENTION, ...page };
    },
  };
}

/** A fake clock whose `sleep` advances time, and that stops the stream at `until`. */
function fakeTime(until) {
  const controller = new AbortController();
  const clock = { now: 0 };
  return {
    clock,
    controller,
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

async function drain(stream) {
  const batches = [];
  for await (const batch of stream) batches.push(batch);
  return batches;
}

// ── #346 jitter the poll interval ─────────────────────────────────────────────

test('jitter keeps every interval inside ±10% and actually spreads them (#346)', () => {
  const random = seeded(346);
  const samples = Array.from({ length: 1000 }, () => jitteredInterval(2000, DEFAULT_POLL_JITTER, random));
  assert.equal(DEFAULT_POLL_JITTER, 0.1);
  for (const ms of samples) {
    assert.ok(ms >= 1800 && ms <= 2200, `interval ${ms} is outside 2000 ±10%`);
  }
  // Spread, not a constant offset: both halves of the band are used, and
  // close to its edges.
  assert.ok(Math.min(...samples) < 1820, `lowest ${Math.min(...samples)} should approach 1800`);
  assert.ok(Math.max(...samples) > 2180, `highest ${Math.max(...samples)} should approach 2200`);
  assert.ok(new Set(samples).size > 990, 'intervals should be distinct');
});

test('the same seed gives the same intervals; zero jitter gives the interval itself (#346)', () => {
  const a = seeded(7);
  const b = seeded(7);
  for (let i = 0; i < 20; i++) {
    assert.equal(jitteredInterval(500, 0.1, a), jitteredInterval(500, 0.1, b));
  }
  assert.equal(jitteredInterval(500, 0, seeded(1)), 500);
  assert.equal(jitteredInterval(0, 0.1, seeded(1)), 0);
});

test("the poller's idle waits are jittered per stream with a seeded source (#346)", async () => {
  const { clock, controller, deps } = fakeTime(Number.POSITIVE_INFINITY);
  const sleeps = [];
  const client = clockedClient(clock);
  await drain(new EventPoller(
    { contractIds: [A], startLedger: 4695000, pollIntervalMs: 1000, maxPollIntervalMs: 1000 },
    {
      client,
      ...deps,
      random: seeded(42),
      sleep: async (ms) => {
        sleeps.push(ms);
        clock.now += ms;
        if (sleeps.length === 50) controller.abort();
      },
    },
  ).stream());
  assert.equal(sleeps.length, 50);
  for (const ms of sleeps) assert.ok(ms >= 900 && ms <= 1100, `wait ${ms} is outside 1000 ±10%`);
  assert.ok(new Set(sleeps).size > 45, 'waits should not all be equal');
});

test('two streams on the same interval drift apart instead of polling in lockstep (#346)', async () => {
  const { clock, deps } = fakeTime(20_000);
  const client = clockedClient(clock);
  await drain(new EventPoller(
    { contractIds: [A, B], startLedger: 4695000, pollIntervalMs: 1000, maxPollIntervalMs: 1000 },
    { client, ...deps, random: seeded(3) },
  ).stream());
  const timesOf = (id) => client.requests.filter((r) => r.id === id).slice(1).map((r) => r.at);
  const aTimes = new Set(timesOf(A));
  const together = timesOf(B).filter((t) => aTimes.has(t)).length;
  assert.ok(timesOf(B).length > 10);
  assert.equal(together, 0, 'after the first poll, A and B should never fire at the same instant');
});

test('pollJitter: 0 turns jitter off, and an out-of-range value is rejected (#346)', async () => {
  const { clock, deps } = fakeTime(5000);
  const sleeps = [];
  const client = clockedClient(clock);
  await drain(new EventPoller(
    { contractIds: [A], startLedger: 4695000, pollIntervalMs: 1000, maxPollIntervalMs: 1000, pollJitter: 0 },
    { client, ...deps, sleep: async (ms) => { sleeps.push(ms); await deps.sleep(ms); } },
  ).stream());
  assert.ok(sleeps.length >= 5);
  assert.ok(sleeps.every((ms) => ms === 1000), `expected exact waits, got ${sleeps}`);

  for (const pollJitter of [-0.1, 1, Number.NaN]) {
    const poller = new EventPoller({ contractIds: [A], pollJitter }, { client: clockedClient(clock) });
    await assert.rejects(() => poller.stream().next(), /pollJitter/);
  }
});

// ── #347 per-stream poll interval ─────────────────────────────────────────────

test('two streams poll at their own rates (#347)', async () => {
  const { clock, deps } = fakeTime(10_000);
  const client = clockedClient(clock);
  await drain(new EventPoller(
    {
      contractIds: [A, B],
      startLedger: 4695000,
      pollIntervalMs: 250,
      maxPollIntervalMs: 250,
      streamPollIntervalMs: { [B]: 2500 },
      pollJitter: 0,
    },
    { client, ...deps },
  ).stream());

  const at = (id) => client.requests.filter((r) => r.id === id).map((r) => r.at);
  // A uses the global 250 ms; B its own 2500 ms. Over 10 s of scheduler time:
  assert.deepEqual(at(B), [0, 2500, 5000, 7500, 10_000]);
  assert.equal(at(A).length, 41);
  const gaps = at(A).slice(1).map((t, i) => t - at(A)[i]);
  assert.ok(gaps.every((g) => g === 250), `A must poll every 250 ms, got gaps ${[...new Set(gaps)]}`);
});

test('a busy stream keeps paging while a quiet sibling waits out its interval (#347)', async () => {
  const { clock, deps } = fakeTime(3000);
  let aPages = 0;
  const client = clockedClient(clock, (id) => {
    // A has five full pages of history; B is quiet.
    if (id === A && aPages < 5) {
      aPages++;
      return { events: [rawEvent(4695000 + aPages, 0, A), rawEvent(4695000 + aPages, 1, A)] };
    }
    return { events: [] };
  });
  await drain(new EventPoller(
    {
      contractIds: [A, B], startLedger: 4695000, pageSize: 2,
      pollIntervalMs: 1000, maxPollIntervalMs: 1000, pollJitter: 0,
    },
    { client, ...deps },
  ).stream());
  const aFirst = client.requests.filter((r) => r.id === A).slice(0, 6).map((r) => r.at);
  const bFirst = client.requests.filter((r) => r.id === B).slice(0, 2).map((r) => r.at);
  assert.deepEqual(aFirst, [0, 0, 0, 0, 0, 0], 'A pages through its history without waiting');
  assert.deepEqual(bFirst, [0, 1000], 'B is not re-polled just because A had more to read');
});

test('a negative per-stream interval is rejected before the first request (#347)', async () => {
  const client = clockedClient({ now: 0 });
  const poller = new EventPoller({ contractIds: [A], streamPollIntervalMs: { [A]: -5 } }, { client });
  await assert.rejects(() => poller.stream().next(), /pollIntervalMs for CDLZ/);
  assert.equal(client.requests.length, 0);
});

// ── #352 stop a stream after repeated failures ────────────────────────────────

test('a stream that keeps failing is stopped while the others carry on (#352)', async () => {
  const { clock, deps } = fakeTime(20_000);
  const failures = [];
  const logs = [];
  const broken = new Error('invalid filter: topic segment is not valid XDR');
  const client = clockedClient(clock, (id) => {
    if (id === A) throw broken;
    return { events: [] };
  });
  await drain(new EventPoller(
    {
      contractIds: [A, B], startLedger: 4695000,
      pollIntervalMs: 1000, maxPollIntervalMs: 1000, pollJitter: 0,
      maxConsecutiveFailures: 3,
    },
    { client, ...deps, log: (m) => logs.push(m), onStreamFailed: (f) => failures.push(f) },
  ).stream());

  const aRequests = client.requests.filter((r) => r.id === A);
  const bRequests = client.requests.filter((r) => r.id === B);
  assert.equal(aRequests.length, 3, 'A is asked exactly maxConsecutiveFailures times, then left alone');
  assert.ok(bRequests.length >= 20, `B must keep polling, got ${bRequests.length} requests`);
  assert.ok(bRequests.at(-1).at > aRequests.at(-1).at + 10_000, 'B is still polled long after A stopped');

  assert.equal(failures.length, 1);
  assert.equal(failures[0].contractId, A);
  assert.equal(failures[0].consecutiveFailures, 3);
  assert.equal(failures[0].error, broken.message);
  // The failed stream's own saved-position key, so a caller can mark that row.
  assert.match(failures[0].cursorKey, /^soroban-testnet\.stellar\.org-[0-9a-f]{8}$/);
  assert.match(logs.join('\n'), /stream \[CDLZ.*\] stopped after 3 consecutive failed polls .*invalid filter/);
});

test('exhausted retries count as failures too, and a success resets the count (#352)', async () => {
  const { clock, deps } = fakeTime(20_000);
  const failures = [];
  // fail, fail, ok, fail, fail, fail -> stops on the sixth request, not the third.
  const script = ['fail', 'fail', 'ok', 'fail', 'fail', 'fail'];
  let n = 0;
  const client = clockedClient(clock, () => {
    const step = script[Math.min(n++, script.length - 1)];
    if (step === 'fail') throw new RetryExhaustedError('RPC is unreachable', 3, new Error('ECONNREFUSED'));
    return { events: [] };
  });
  await assert.rejects(
    () => drain(new EventPoller(
      { contractIds: [A], startLedger: 4695000, pollIntervalMs: 100, pollJitter: 0, maxConsecutiveFailures: 3 },
      { client, ...deps, onStreamFailed: (f) => failures.push(f) },
    ).stream()),
    /every stream has stopped after repeated failures: CDLZ/,
  );
  assert.equal(client.requests.length, 6);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].consecutiveFailures, 3);
  assert.match(failures[0].error, /RPC is unreachable/);
});

test('without maxConsecutiveFailures an unexpected error is still fatal (#352)', async () => {
  const client = clockedClient({ now: 0 }, () => { throw new Error('invalid contract id encoding'); });
  const poller = new EventPoller({ contractIds: [A], startLedger: 4695000 }, { client, sleep: async () => {} });
  await assert.rejects(() => poller.stream().next(), /invalid contract id encoding/);
});

test('maxConsecutiveFailures must be a non-negative integer (#352)', async () => {
  for (const maxConsecutiveFailures of [-1, 1.5]) {
    const poller = new EventPoller({ contractIds: [A], maxConsecutiveFailures }, { client: clockedClient({ now: 0 }) });
    await assert.rejects(() => poller.stream().next(), /maxConsecutiveFailures/);
  }
});

// ── #345 continue past a cursor that fell out of retention ────────────────────

/** A recording of a node that has forgotten the saved cursor. */
function retentionMissRecording() {
  const page = { events: [rawEvent(4576358, 0)], cursor: 'fresh-1', ...RETENTION };
  return {
    version: 1,
    recordedAt: '2026-12-20T00:00:00Z',
    meta: { network: 'testnet', rpcUrl: 'https://soroban-testnet.stellar.org' },
    exchanges: [
      // Startup: the warm-restart retention comparison (#17).
      { method: 'retention', args: null, response: RETENTION },
      // The saved cursor is refused with the node's real out-of-range error.
      {
        method: 'getEvents',
        args: { filters: [{ type: 'contract', contractIds: [A] }], cursor: 'ancient', limit: 200 },
        error: {
          name: 'Error',
          message: 'cursor must be within the ledger range: 4576358 - 4697317',
          code: -32600,
        },
      },
      // Recovery reads the window again, then the stream restarts at its start.
      { method: 'retention', args: null, response: RETENTION },
      {
        method: 'getEvents',
        args: { filters: [{ type: 'contract', contractIds: [A] }], startLedger: 4576358, limit: 200 },
        response: page,
      },
    ],
  };
}

test('a recorded range error resumes the stream and logs the gap (#345)', async () => {
  const client = new RecordedRpcClient(retentionMissRecording());
  const cursors = new MemoryCursorStore();
  await cursors.save(`gap:${A}`, { cursor: 'ancient', ledger: 4500000, updatedAt: '2026-12-01T00:00:00Z' });
  const logs = [];
  const gaps = [];
  const [batch] = await (async () => {
    const out = [];
    for await (const b of new EventPoller({ contractIds: [A] }, {
      client, cursors, cursorKey: 'gap', sleep: async () => {},
      log: (m) => logs.push(m), onGap: (g) => gaps.push(g),
    }).stream()) {
      out.push(b);
      break;
    }
    return out;
  })();

  // Resumed from the oldest retained ledger.
  assert.deepEqual(batch.events.map((e) => e.ledger), [4576358]);
  // The stale cursor is gone, so a restart does not hit the same error. (The
  // new one is saved once the consumer acknowledges the batch.)
  assert.equal(await cursors.load(`gap:${A}`), null);
  // The missing range is logged, from the saved position to the oldest ledger.
  assert.match(logs.join('\n'), /Ledgers 4500001\.\.4576357 are missing from this stream \[CDLZ\w+\] and are recorded as a gap/);
  // And reported once, as an open gap.
  assert.equal(gaps.length, 1);
  assert.deepEqual(
    { ...gaps[0], detectedAt: undefined },
    { cursorKey: `gap:${A}`, contractId: A, fromLedger: 4500001, toLedger: 4576357, backfilled: false, detectedAt: undefined },
  );
});

test('with an archive the gap is backfilled before the stream carries on (#345)', async () => {
  const client = new RecordedRpcClient(retentionMissRecording());
  const cursors = new MemoryCursorStore();
  await cursors.save(`gap:${A}`, { cursor: 'ancient', ledger: 4570000, updatedAt: '' });
  const archiveRequests = [];
  const archive = {
    async getEvents(args) {
      archiveRequests.push(args);
      // One event inside the gap per window, one outside it that must be dropped.
      const events = [rawEvent(args.startLedger, 0), rawEvent(args.endLedger + 1, 9)];
      return { events, cursor: 'archive', latestLedger: args.endLedger, oldestLedger: args.startLedger };
    },
  };
  const gaps = [];
  const batches = [];
  for await (const b of new EventPoller({ contractIds: [A] }, {
    client, cursors, cursorKey: 'gap', sleep: async () => {}, archive, onGap: (g) => gaps.push({ ...g }),
  }).stream()) {
    batches.push(b);
    if (batches.at(-1).events.some((e) => e.ledger === 4576358)) break;
  }

  // 4570001..4576357 is 6357 ledgers: two archive windows.
  assert.deepEqual(archiveRequests.map((r) => [r.startLedger, r.endLedger]), [[4570001, 4574096], [4574097, 4576357]]);
  assert.deepEqual(archiveRequests[0].filters, [{ type: 'contract', contractIds: [A] }]);
  // Archive events come first, in ledger order, then the live stream.
  assert.deepEqual(batches.map((b) => b.events.map((e) => e.ledger)), [[4570001], [4574097], [4576358]]);
  assert.equal(batches[0].progress.caughtUp, false);
  // Reported open first, then backfilled.
  assert.deepEqual(gaps.map((g) => [g.fromLedger, g.toLedger, g.backfilled]), [
    [4570001, 4576357, false],
    [4570001, 4576357, true],
  ]);
});

test('a failed archive backfill leaves the gap open and the stream still resumes (#345)', async () => {
  const client = new RecordedRpcClient(retentionMissRecording());
  const cursors = new MemoryCursorStore();
  await cursors.save(`gap:${A}`, { cursor: 'ancient', ledger: 4570000, updatedAt: '' });
  const logs = [];
  const gaps = [];
  const archive = { async getEvents() { throw new Error('archive request failed (404)'); } };
  const out = [];
  for await (const b of new EventPoller({ contractIds: [A] }, {
    client, cursors, cursorKey: 'gap', sleep: async () => {}, archive,
    log: (m) => logs.push(m), onGap: (g) => gaps.push(g),
  }).stream()) {
    out.push(b);
    break;
  }
  assert.deepEqual(out[0].events.map((e) => e.ledger), [4576358]);
  assert.deepEqual(gaps.map((g) => g.backfilled), [false]);
  assert.match(logs.join('\n'), /archive backfill of ledgers 4570001\.\.4576357 .* failed: archive request failed \(404\); the gap stays open/);
});

test('only the stream whose cursor fell out of retention restarts (#345)', async () => {
  const cursors = new MemoryCursorStore();
  await cursors.save(`k:${A}`, { cursor: 'ancient', ledger: 100, updatedAt: '' });
  await cursors.save(`k:${B}`, { cursor: 'recent', ledger: 4697000, updatedAt: '' });
  const requests = [];
  let refused = false;
  const client = {
    rpcUrl: 'https://soroban-testnet.stellar.org',
    async retention() { return RETENTION; },
    async getEvents(args) {
      const id = args.filters[0].contractIds[0];
      requests.push({ id, cursor: args.cursor, startLedger: args.startLedger });
      if (id === A && args.cursor === 'ancient' && !refused) {
        refused = true;
        throw Object.assign(new Error('cursor must be within the ledger range: 4576358 - 4697317'), { code: -32600 });
      }
      return { events: [], cursor: `${id}-next`, ...RETENTION };
    },
  };
  const controller = new AbortController();
  let sleeps = 0;
  await drain(new EventPoller({ contractIds: [A, B] }, {
    client, cursors, cursorKey: 'k', signal: controller.signal,
    sleep: async () => { if (++sleeps === 2) controller.abort(); },
  }).stream());
  assert.ok(requests.filter((r) => r.id === B).every((r) => r.startLedger === undefined),
    `B kept its own cursor: ${JSON.stringify(requests.filter((r) => r.id === B))}`);
  assert.equal(requests.find((r) => r.id === A && r.startLedger !== undefined)?.startLedger, 4576358);
});
