import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Poller } from './poller.js';
import type { StreamConfig, LedgerClient, EventSink, Logger } from './types.js';

interface FakeClock {
  now: () => number;
  advance: (ms: number) => void;
}

function createFakeClock(start = 0): FakeClock {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

function createLogger() {
  const info = vi.fn();
  const warn = vi.fn();
  const error = vi.fn();
  const debug = vi.fn();
  const logger: Logger = { info, warn, error, debug };
  return { logger, info, warn, error, debug };
}

function createLedger(ledger: number): LedgerClient {
  return {
    getLatestLedger: vi.fn(async () => ledger),
  };
}

function createSink(): EventSink & { indexed: number } {
  const sink = {
    indexed: 0,
    async write(events: unknown[]) {
      sink.indexed += events.length;
    },
  };
  return sink as unknown as EventSink & { indexed: number };
}

const STREAM_A: StreamConfig = {
  id: 'stream-a',
  startLedger: 100,
  batchSize: 10,
};

const STREAM_B: StreamConfig = {
  id: 'stream-b',
  startLedger: 200,
  batchSize: 10,
};

describe('Poller periodic summary log', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('emits exactly one info summary line per stream after the configured interval', async () => {
    const clock = createFakeClock(1_000_000);
    const { logger, info } = createLogger();
    const ledger = createLedger(150);
    const sink = createSink();

    const poller = new Poller({
      streams: [STREAM_A, STREAM_B],
      ledger,
      sink,
      logger,
      summaryIntervalMs: 60_000,
      now: clock.now,
      fetchEvents: vi.fn(async (stream: StreamConfig) => {
        // Return a couple of events per poll so counters are non-zero.
        return [
          { ledger: stream.startLedger + 1, id: `${stream.id}-1` },
          { ledger: stream.startLedger + 2, id: `${stream.id}-2` },
        ];
      }),
    });

    await poller.pollOnce();
    await poller.pollOnce();

    // No summary yet: interval has not elapsed.
    expect(info).not.toHaveBeenCalled();

    clock.advance(60_000);
    await poller.pollOnce();

    const summaryCalls = info.mock.calls.filter((call) =>
      String(call[0]).toLowerCase().includes('summary'),
    );
    expect(summaryCalls).toHaveLength(2);

    const streamA = summaryCalls.find((call) => String(call[0]).includes('stream-a'));
    const streamB = summaryCalls.find((call) => String(call[0]).includes('stream-b'));
    expect(streamA).toBeDefined();
    expect(streamB).toBeDefined();

    // Each summary must contain events indexed, current ledger, and lag.
    for (const call of [streamA!, streamB!]) {
      const message = String(call[0]);
      expect(message).toMatch(/events/i);
      expect(message).toMatch(/ledger/i);
      expect(message).toMatch(/lag/i);
    }

    // stream-a: 2 polls * 2 events = 4 events indexed since last summary.
    expect(String(streamA![0])).toContain('4');
    // current ledger 150, lag = 150 - (100 + 4) = 46
    expect(String(streamA![0])).toContain('150');
    expect(String(streamA![0])).toContain('46');

    // stream-b: 2 polls * 2 events = 4 events indexed since last summary.
    expect(String(streamB![0])).toContain('4');
    // current ledger 150, lag = 150 - (200 + 4) clamped at 0 => 0
    expect(String(streamB![0])).toContain('150');
  });

  it('resets counters after each summary', async () => {
    const clock = createFakeClock(0);
    const { logger, info } = createLogger();
    const ledger = createLedger(500);
    const sink = createSink();

    let eventsPerPoll = 3;

    const poller = new Poller({
      streams: [STREAM_A],
      ledger,
      sink,
      logger,
      summaryIntervalMs: 30_000,
      now: clock.now,
      fetchEvents: vi.fn(async (stream: StreamConfig) =>
        Array.from({ length: eventsPerPoll }, (_, i) => ({
          ledger: stream.startLedger + i + 1,
          id: `${stream.id}-${i}`,
        })),
      ),
    });

    await poller.pollOnce();
    await poller.pollOnce();

    clock.advance(30_000);
    await poller.pollOnce();

    const firstSummaries = info.mock.calls.filter((call) =>
      String(call[0]).toLowerCase().includes('summary'),
    );
    expect(firstSummaries).toHaveLength(1);
    // 2 polls * 3 events = 6 events indexed.
    expect(String(firstSummaries[0][0])).toContain('6');

    // Change event count for the next window.
    eventsPerPoll = 1;

    await poller.pollOnce();
    await poller.pollOnce();

    // Still within the same window: no new summary.
    expect(
      info.mock.calls.filter((call) => String(call[0]).toLowerCase().includes('summary')),
    ).toHaveLength(1);

    clock.advance(30_000);
    await poller.pollOnce();

    const allSummaries = info.mock.calls.filter((call) =>
      String(call[0]).toLowerCase().includes('summary'),
    );
    expect(allSummaries).toHaveLength(2);

    // Second summary must reflect only the 2 events indexed since the last summary.
    const secondMessage = String(allSummaries[1][0]);
    expect(secondMessage).toContain('2');
    expect(secondMessage).not.toContain('8');
  });

  it('does not emit a summary before the interval elapses', async () => {
    const clock = createFakeClock(0);
    const { logger, info } = createLogger();
    const ledger = createLedger(120);
    const sink = createSink();

    const poller = new Poller({
      streams: [STREAM_A],
      ledger,
      sink,
      logger,
      summaryIntervalMs: 120_000,
      now: clock.now,
      fetchEvents: vi.fn(async () => [{ ledger: 101, id: 'e1' }]),
    });

    await poller.pollOnce();
    clock.advance(60_000);
    await poller.pollOnce();
    clock.advance(59_999);
    await poller.pollOnce();

    expect(
      info.mock.calls.filter((call) => String(call[0]).toLowerCase().includes('summary')),
    ).toHaveLength(0);

    clock.advance(1);
    await poller.pollOnce();

    expect(
      info.mock.calls.filter((call) => String(call[0]).toLowerCase().includes('summary')),
    ).toHaveLength(1);
  });
});