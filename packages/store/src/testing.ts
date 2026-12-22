/**
 * A parameterised conformance suite for any `EventStore` implementation (#38).
 *
 * `test/sqlite-store.test.js` was written against the trait but instantiated
 * `SqliteEventStore` directly, so a second backend (#22, Postgres) could not
 * reuse it without a copy-paste that would drift the moment either one
 * changed. `runEventStoreSuite()` registers `node:test` tests against
 * whatever factory it is given; SQLite runs through it in
 * `test/conformance.test.js`, and a Postgres implementation can call the same
 * function against its own factory, unchanged.
 *
 * Scope is deliberately the interface contract only — nothing here reaches
 * into a specific backend's storage, so a test passing here is evidence about
 * `EventStore`, not about SQLite. Backend-specific behaviour (does a query use
 * a particular index, does VACUUM shrink a file, what a WAL is) stays in that
 * backend's own test file, because asserting it here would make this suite
 * fail against every backend that isn't SQLite.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { EventStore } from './store.js';
import type { ContractSpecRecord, RawEventInput } from './types.js';
import { decodeEvent, topicKey } from './decode.js';
import { decodeTypedFields, decoderFromRecord } from './typed-fields.js';
import { nativeToScVal } from '@stellar/stellar-sdk';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveAndPrune, importArchive, listArchiveFiles } from './archive.js';
import { digestStore } from './copy.js';

export interface EventStoreSuiteOptions {
  /** Human-readable name, used as the test suite's label. */
  name: string;
  /** Build a fresh, already-migrated, empty store. Called once per test. */
  createStore: () => Promise<EventStore>;
  /**
   * Real captured RPC events to seed with — the shape `insertEvents` expects.
   * Needs at least 4 events, at least two different contract ids, and at
   * least one event with `inSuccessfulContractCall: false`, or several tests
   * will report "expected the fixture to contain..." rather than a real
   * failure. `fixtures/testnet-events.json` satisfies all of this.
   */
  fixtureEvents: RawEventInput[];
  /**
   * Opt-in typed-field coverage (#398, #399): a factory for a store with the
   * typed field index on, the specs to load, and one contract/event/field
   * combination in the fixture to exercise.
   */
  typed?: {
    createStore: () => Promise<EventStore>;
    specs: ContractSpecRecord[];
    contractId: string;
    eventName: string;
    /** A field with repeated values, for distinct values and text-sort ties. */
    valueField: string;
    /** An integer field, for the numeric sort. */
    numericField: string;
  };
}

export function runEventStoreSuite(options: EventStoreSuiteOptions): void {
  const { name, createStore, fixtureEvents } = options;
  const contractIds = [...new Set(fixtureEvents.map((e) => e.contractId))];
  const someContract = contractIds[0]!;
  const unsuccessful = fixtureEvents.find((e) => !e.inSuccessfulContractCall);
  assert.ok(contractIds.length >= 2, 'fixtureEvents needs at least two distinct contract ids');
  assert.ok(unsuccessful, 'fixtureEvents needs at least one unsuccessful contract call');

  async function seeded(): Promise<EventStore> {
    const store = await createStore();
    await store.insertEvents(fixtureEvents);
    return store;
  }

  test(`[${name}] insertEvents is idempotent on event id`, async () => {
    const store = await createStore();
    const first = await store.insertEvents(fixtureEvents);
    const second = await store.insertEvents(fixtureEvents);
    assert.equal(first, fixtureEvents.length);
    assert.equal(second, 0, 'replaying the same batch must insert nothing new');
    assert.equal((await store.getStats()).eventCount, fixtureEvents.length);
    await store.close();
  });

  test(`[${name}] insertEvents on an empty array is a no-op`, async () => {
    const store = await createStore();
    assert.equal(await store.insertEvents([]), 0);
    await store.close();
  });

  test(`[${name}] getEvent returns a stored event, and null for an unknown id`, async () => {
    const store = await seeded();
    const event = await store.getEvent(fixtureEvents[0]!.id);
    assert.equal(event?.id, fixtureEvents[0]!.id);
    assert.equal(event?.contractId, fixtureEvents[0]!.contractId);
    assert.equal(await store.getEvent('definitely-not-a-real-id'), null);
    await store.close();
  });

  test(`[${name}] keyset pagination walks the whole set exactly once`, async () => {
    const store = await seeded();
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 100; guard++) {
      const page = await store.queryEvents({ limit: 5, ...(cursor ? { cursor } : {}) });
      seen.push(...page.events.map((e) => e.id));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    assert.equal(seen.length, fixtureEvents.length);
    assert.equal(new Set(seen).size, fixtureEvents.length, 'no event appeared on two pages');
    await store.close();
  });

  for (const order of ['desc', 'asc'] as const) {
    test(`[${name}] paging forward then back returns the original pages exactly (order: ${order})`, async () => {
      const store = await seeded();

      // Walk forward, remembering each page and the prevCursor it handed out.
      const forward: { ids: string[]; prevCursor: string | null }[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 100; guard++) {
        const page = await store.queryEvents({ limit: 5, order, ...(cursor ? { cursor } : {}) });
        forward.push({ ids: page.events.map((e) => e.id), prevCursor: page.prevCursor });
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      assert.ok(forward.length > 2, 'the fixture must span several pages for this to mean anything');
      assert.equal(forward[0]!.prevCursor, null, 'the first page has no previous page');
      assert.ok(forward.slice(1).every((p) => p.prevCursor !== null), 'every later page has one');

      // Walk back from the last page: each step must reproduce the page before it.
      for (let i = forward.length - 1; i > 0; i--) {
        const back = await store.queryEvents({
          limit: 5,
          order,
          direction: 'backward',
          cursor: forward[i]!.prevCursor!,
        });
        assert.deepEqual(
          back.events.map((e) => e.id),
          forward[i - 1]!.ids,
          `going back from page ${i} must return page ${i - 1} exactly`,
        );
        assert.equal(back.prevCursor, forward[i - 1]!.prevCursor);
        assert.notEqual(back.nextCursor, null, 'a page reached by going back has a page after it');
      }
      await store.close();
    });
  }

  test(`[${name}] backward without a cursor returns the last page, and it has no nextCursor`, async () => {
    const store = await seeded();
    const forwardAll: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 100; guard++) {
      const page = await store.queryEvents({ limit: 5, ...(cursor ? { cursor } : {}) });
      forwardAll.push(...page.events.map((e) => e.id));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    const last = await store.queryEvents({ limit: 5, direction: 'backward' });
    assert.deepEqual(last.events.map((e) => e.id), forwardAll.slice(-5));
    assert.equal(last.nextCursor, null);
    assert.notEqual(last.prevCursor, null);
    await store.close();
  });

  test(`[${name}] a single page has neither cursor`, async () => {
    const store = await seeded();
    const page = await store.queryEvents({ limit: 1000 });
    assert.equal(page.nextCursor, null);
    assert.equal(page.prevCursor, null);
    await store.close();
  });

  test(`[${name}] getLatestEventId is the newest id, and null when empty`, async () => {
    const empty = await createStore();
    assert.equal(await empty.getLatestEventId(), null);
    await empty.close();

    const store = await seeded();
    const newest = await store.queryEvents({ limit: 1 });
    assert.equal(await store.getLatestEventId(), newest.events[0]!.id);
    await store.close();
  });

  test(`[${name}] skipTotal leaves the events alone and reports no total`, async () => {
    const store = await seeded();
    const counted = await store.queryEvents({ limit: 5 });
    const skipped = await store.queryEvents({ limit: 5, skipTotal: true });
    assert.deepEqual(skipped.events, counted.events);
    assert.equal(skipped.total, 0);
    await store.close();
  });

  test(`[${name}] order: 'asc' reverses the default newest-first stream`, async () => {
    const store = await seeded();
    const desc = await store.queryEvents({ limit: 1000 });
    const asc = await store.queryEvents({ limit: 1000, order: 'asc' });
    assert.deepEqual(
      asc.events.map((e) => e.id),
      [...desc.events.map((e) => e.id)].reverse(),
    );
    await store.close();
  });

  test(`[${name}] filtering by contractId returns only that contract`, async () => {
    const store = await seeded();
    const page = await store.queryEvents({ contractId: someContract, limit: 1000 });
    assert.ok(page.events.length > 0);
    assert.ok(page.events.every((e) => e.contractId === someContract));
    const expected = fixtureEvents.filter((e) => e.contractId === someContract).length;
    assert.equal(page.total, expected);
    await store.close();
  });

  test(`[${name}] filtering by event type returns only that type (#150)`, async () => {
    const store = await createStore();
    const systemEvent: RawEventInput = { ...fixtureEvents[0]!, id: 'system-event-under-test', type: 'system' };
    await store.insertEvents([...fixtureEvents, systemEvent]);
    const contract = await store.queryEvents({ type: 'contract', limit: 1000 });
    assert.equal(contract.total, fixtureEvents.length);
    assert.ok(contract.events.every((e) => e.type === 'contract'));
    const system = await store.queryEvents({ type: 'system', limit: 1000 });
    assert.deepEqual(system.events.map((e) => e.id), ['system-event-under-test']);
    await store.close();
  });

  test(`[${name}] contractIds ORs several contracts into one page (#151)`, async () => {
    const store = await seeded();
    const two = contractIds.slice(0, 2);
    const expected = fixtureEvents.filter((e) => two.includes(e.contractId));
    const page = await store.queryEvents({ contractIds: two, limit: 1000 });
    assert.equal(page.total, expected.length);
    assert.ok(page.events.length > 0);
    assert.ok(page.events.every((e) => two.includes(e.contractId)));
    const ids = page.events.map((e) => e.id);
    assert.deepEqual(ids, [...ids].sort().reverse(), 'the page is ordered by id descending, not grouped by contract');

    // Keyset pagination across the OR walks both contracts' events exactly once.
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 50; guard++) {
      const p = await store.queryEvents({ contractIds: two, limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...p.events.map((e) => e.id));
      if (!p.nextCursor) break;
      cursor = p.nextCursor;
    }
    assert.equal(seen.length, expected.length);
    assert.equal(new Set(seen).size, expected.length, 'no event appeared on two pages');

    // An explicitly empty list is the empty set, not "no filter".
    assert.equal((await store.queryEvents({ contractIds: [], limit: 10 })).total, 0);
    // And the two spellings of "one contract" cannot be combined.
    await assert.rejects(
      () => store.queryEvents({ contractId: someContract, contractIds: two }),
      /contractId and contractIds/,
    );
    await store.close();
  });

  test(`[${name}] listTopics can count a topic position other than the first (#153)`, async () => {
    const store = await seeded();

    // The default — position 0 — is exactly what earlier versions returned.
    const first = await store.listTopics(someContract);
    const explicit = await store.listTopics(someContract, { position: 0 });
    assert.deepEqual(explicit, first);
    assert.ok(first.length > 0);

    // Position 1 counts the second topic's scalar values instead. Read them
    // back decoded — the stored column is the scalar rendering, so a
    // non-scalar second topic simply does not appear.
    const mine = (await store.queryEvents({ contractId: someContract, limit: 1000 })).events;
    const expected = new Map<string, number>();
    for (const e of mine) {
      const v = e.topics[1]?.value;
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        const key = String(v);
        expected.set(key, (expected.get(key) ?? 0) + 1);
      }
    }
    assert.ok(expected.size > 0, 'fixture needs a contract whose events carry a scalar second topic');
    const second = await store.listTopics(someContract, { position: 1 });
    assert.deepEqual(new Map(second.map((r) => [r.topic, r.count])), expected);

    // Positions beyond the indexed columns are rejected, not silently misread.
    await assert.rejects(() => store.listTopics(someContract, { position: 4 }), /position/);
    await store.close();
  });

  test(`[${name}] filtering by txHash returns only that transaction's events`, async () => {
    const store = await seeded();
    const txHash = fixtureEvents[0]!.txHash;
    const page = await store.queryEvents({ txHash, limit: 1000 });
    assert.ok(page.events.length > 0);
    assert.ok(page.events.every((e) => e.txHash === txHash));
    await store.close();
  });

  test(`[${name}] ledger range filters are inclusive on both ends`, async () => {
    const store = await seeded();
    const ledgers = fixtureEvents.map((e) => e.ledger);
    const min = Math.min(...ledgers);
    const max = Math.max(...ledgers);
    const all = await store.queryEvents({ fromLedger: min, toLedger: max, limit: 1000 });
    assert.equal(all.total, fixtureEvents.length);
    const none = await store.queryEvents({ toLedger: min - 1, limit: 10 });
    assert.equal(none.total, 0);
    await store.close();
  });

  test(`[${name}] successfulOnly excludes failed contract calls; the default keeps them`, async () => {
    const store = await seeded();
    const all = await store.queryEvents({ limit: 1000 });
    const ok = await store.queryEvents({ successfulOnly: true, limit: 1000 });
    assert.ok(all.total > ok.total);
    assert.ok(ok.events.every((e) => e.inSuccessfulContractCall));
    await store.close();
  });

  test(`[${name}] limit is clamped to the documented bounds rather than rejected`, async () => {
    const store = await seeded();
    const page = await store.queryEvents({ limit: 999_999 });
    assert.ok(page.events.length <= fixtureEvents.length);
    await store.close();
  });

  test(`[${name}] a filter matching nothing returns an empty page, not an error`, async () => {
    const store = await seeded();
    const page = await store.queryEvents({ txHash: 'f'.repeat(64), limit: 10 });
    assert.equal(page.total, 0);
    assert.deepEqual(page.events, []);
    assert.equal(page.nextCursor, null);
    await store.close();
  });

  test(`[${name}] listContracts summarises each contract, most recently active first`, async () => {
    const store = await seeded();
    const contracts = await store.listContracts(100);
    assert.ok(contracts.length >= 2);
    const ids = contracts.map((c) => c.contractId);
    assert.equal(new Set(ids).size, ids.length, 'no contract listed twice');
    for (const c of contracts) {
      assert.equal(c.eventCount, fixtureEvents.filter((e) => e.contractId === c.contractId).length);
    }
    await store.close();
  });

  test(`[${name}] listContractsPage keeps its ledger snapshot while new events arrive`, async () => {
    const store = await seeded();
    const expected = await store.listContracts(1000);
    expected.sort(
      (a, b) => b.lastLedger - a.lastLedger || (a.contractId < b.contractId ? -1 : a.contractId > b.contractId ? 1 : 0),
    );
    const first = await store.listContractsPage(1);
    assert.deepEqual(first.contracts, expected.slice(0, 1));
    const firstCursor = first.nextCursor;
    if (firstCursor === null) throw new Error('the contract fixture must span multiple pages');

    const lastLedger = Math.max(...fixtureEvents.map((event) => event.ledger));
    const laterLedger = lastLedger + 1;
    const laterEvent = {
      ...fixtureEvents[0]!,
      id: `${(BigInt(laterLedger) * 4294967296n).toString().padStart(19, '0')}-0000000000`,
      contractId: first.contracts[0]!.contractId,
      ledger: laterLedger,
      ledgerClosedAt: new Date(new Date(fixtureEvents.at(-1)!.ledgerClosedAt).getTime() + 5000).toISOString(),
    };
    await store.insertEvents([laterEvent]);

    const seen = [...first.contracts];
    let cursor: string | null = firstCursor;
    while (cursor) {
      const page = await store.listContractsPage(1, cursor);
      seen.push(...page.contracts);
      cursor = page.nextCursor;
    }
    assert.deepEqual(seen, expected);
    await store.close();
  });

  test(`[${name}] getStats reflects what was actually inserted`, async () => {
    const store = await seeded();
    const stats = await store.getStats();
    assert.equal(stats.eventCount, fixtureEvents.length);
    assert.equal(stats.contractCount, contractIds.length);
    assert.equal(stats.minLedger, Math.min(...fixtureEvents.map((e) => e.ledger)));
    assert.equal(stats.maxLedger, Math.max(...fixtureEvents.map((e) => e.ledger)));
    await store.close();
  });

  test(`[${name}] getStats counts a row whose decode failed (#160)`, async () => {
    const store = await seeded();
    // A value that is not decodable XDR: the decoder records decode_error on
    // the row rather than throwing, and the stat must see it.
    const bad: RawEventInput = {
      ...fixtureEvents[0]!, id: 'decode-error-under-test', value: 'not valid xdr',
    };
    await store.insertEvents([bad]);
    const stats = await store.getStats();
    assert.equal(stats.eventCount, fixtureEvents.length + 1);
    assert.equal(stats.decodeErrorCount, 1);
    await store.close();
  });

  test(`[${name}] getStats on an empty store reports zero, not an error`, async () => {
    const store = await createStore();
    const stats = await store.getStats();
    assert.equal(stats.eventCount, 0);
    assert.equal(stats.contractCount, 0);
    await store.close();
  });

  test(`[${name}] pruneBefore removes rows below the threshold and leaves the rest`, async () => {
    const store = await seeded();
    const ledgers = [...new Set(fixtureEvents.map((e) => e.ledger))].sort((a, b) => a - b);
    const threshold = ledgers[Math.floor(ledgers.length / 2)]!;
    const removed = await store.pruneBefore(threshold);
    const remaining = await store.queryEvents({ limit: 1000 });
    assert.equal(removed, fixtureEvents.filter((e) => e.ledger < threshold).length);
    assert.ok(remaining.events.every((e) => e.ledger >= threshold));
    await store.close();
  });

  test(`[${name}] deleteEvents removes exactly the named rows, ignoring unknown ids`, async () => {
    const store = await seeded();
    const ids = fixtureEvents.slice(0, 3).map((e) => e.id);
    const removed = await store.deleteEvents([...ids, 'not-an-event-id']);
    assert.equal(removed, 3);
    for (const id of ids) assert.equal(await store.getEvent(id), null);
    assert.equal((await store.getStats()).eventCount, fixtureEvents.length - 3);
    assert.equal(await store.deleteEvents([]), 0);
    // A deleted id can be inserted again: the reorg path deletes, then re-inserts.
    assert.equal(await store.insertEvents(fixtureEvents.slice(0, 1)), 1);
    await store.close();
  });

  /**
   * The contract with the most events carrying a topic at `position`, and the
   * counts it should produce.
   *
   * Derived from the store's own decoded events rather than hardcoded, because
   * the fixture is real captured data and a replacement should move these
   * numbers rather than break the test. `queryEvents` is independently covered
   * above, so leaning on it here is not circular in any way that matters.
   */
  async function expectedTopics(store: EventStore, position: number) {
    const all = await store.queryEvents({ limit: 1000 });
    const perContract = new Map<string, Map<string, number>>();
    for (const event of all.events) {
      const value = event.topics[position]?.value;
      if (typeof value !== 'string') continue;
      const counts = perContract.get(event.contractId) ?? new Map<string, number>();
      counts.set(value, (counts.get(value) ?? 0) + 1);
      perContract.set(event.contractId, counts);
    }
    const [contractId, counts] = [...perContract.entries()].sort(
      (a, b) => [...b[1].values()].reduce((x, y) => x + y, 0) - [...a[1].values()].reduce((x, y) => x + y, 0),
    )[0]!;
    return { contractId, counts };
  }

  test(`[${name}] listTopics counts the first topic by default`, async () => {
    const store = await seeded();
    const { contractId, counts } = await expectedTopics(store, 0);

    const topics = await store.listTopics(contractId);
    assert.deepEqual(
      new Map(topics.map((t) => [t.topic, t.count])),
      counts,
      'the default output changed',
    );
    // Every spelling of "position 0" agrees, so the default is genuinely the
    // old behaviour and not merely similar to it.
    assert.deepEqual(await store.listTopics(contractId, {}), topics);
    assert.deepEqual(await store.listTopics(contractId, { position: 0 }), topics);
    // Most frequent first.
    for (let i = 1; i < topics.length; i++) assert.ok(topics[i - 1]!.count >= topics[i]!.count);
    await store.close();
  });

  test(`[${name}] listTopics counts a later position, which is where the addresses are`, async () => {
    const store = await seeded();
    // On a SAC transfer, topic0 is just `transfer` and topic1 is the sender —
    // the question #153 exists to answer.
    const { contractId, counts } = await expectedTopics(store, 1);
    assert.ok(counts.size > 0, 'the fixture needs a contract with a second topic');

    const topics = await store.listTopics(contractId, { position: 1 });
    assert.deepEqual(new Map(topics.map((t) => [t.topic, t.count])), counts);
    for (let i = 1; i < topics.length; i++) assert.ok(topics[i - 1]!.count >= topics[i]!.count);

    // And it is genuinely different from position 0, or this proves nothing.
    const first = await store.listTopics(contractId, { position: 0 });
    assert.notDeepEqual(
      topics.map((t) => t.topic),
      first.map((t) => t.topic),
    );
    await store.close();
  });

  test(`[${name}] listTopics respects limit alongside position`, async () => {
    const store = await seeded();
    const { contractId, counts } = await expectedTopics(store, 1);
    if (counts.size < 2) {
      await store.close();
      return;
    }
    const capped = await store.listTopics(contractId, { position: 1, limit: 1 });
    assert.equal(capped.length, 1);
    assert.equal(capped[0]!.count, Math.max(...counts.values()));
    await store.close();
  });

  test(`[${name}] listTopics refuses a position without a column`, async () => {
    const store = await seeded();
    const { contractId } = await expectedTopics(store, 0);
    // Positions past the fourth live in event_topics (#164), so counting them
    // this way would silently return nothing rather than fail.
    for (const position of [4, -1, 1.5]) {
      await assert.rejects(
        () => store.listTopics(contractId, { position: position as 0 | 1 | 2 | 3 }),
        /position must be/,
        `position ${position} was accepted`,
      );
    }
    await store.close();
  });

  test(`[${name}] prune by contract leaves every other contract untouched`, async () => {
    const store = await seeded();
    const byContract = new Map<string, number>();
    for (const event of fixtureEvents) {
      byContract.set(event.contractId, (byContract.get(event.contractId) ?? 0) + 1);
    }
    // The busiest contract, so this removes several rows rather than one and
    // the "everything else survived" assertion has something to say.
    const [target, expected] = [...byContract.entries()].sort((a, b) => b[1] - a[1])[0]!;

    const removed = await store.prune({ contractId: target });
    assert.equal(removed, expected);
    assert.equal((await store.queryEvents({ contractId: target, limit: 1000 })).total, 0);

    for (const [contractId, count] of byContract) {
      if (contractId === target) continue;
      assert.equal(
        (await store.queryEvents({ contractId, limit: 1000 })).total,
        count,
        `${contractId} lost rows to another contract's prune`,
      );
    }
    assert.equal((await store.getStats()).eventCount, fixtureEvents.length - expected);
    // Nothing internally inconsistent survived it — `lens verify` reads this.
    assert.deepEqual(await store.checkIntegrity(), []);
    await store.close();
  });

  test(`[${name}] prune by age uses ledger close time, not when the row was indexed`, async () => {
    const store = await seeded();
    const closes = fixtureEvents
      .map((e) => Math.floor(new Date(e.ledgerClosedAt).getTime() / 1000))
      .sort((a, b) => a - b);
    const oldest = closes[0]!;
    const newest = closes[closes.length - 1]!;

    // The fixture is real captured data, so it is already years old by now:
    // an age far past it keeps everything, and one just inside it keeps none.
    const nowSeconds = Math.floor(Date.now() / 1000);
    const daysSinceNewest = (nowSeconds - newest) / 86_400;
    const daysSinceOldest = (nowSeconds - oldest) / 86_400;

    assert.equal(await store.prune({ olderThanDays: daysSinceOldest + 1 }), 0);
    assert.equal((await store.getStats()).eventCount, fixtureEvents.length);

    const removed = await store.prune({ olderThanDays: Math.max(daysSinceNewest - 1, 0.5) });
    assert.ok(removed > 0, 'expected the fixture to be older than the cutoff');
    await store.close();
  });

  test(`[${name}] prune combines its filters with AND`, async () => {
    const store = await seeded();
    const contractId = fixtureEvents[0]!.contractId;
    const ledgers = [...new Set(fixtureEvents.map((e) => e.ledger))].sort((a, b) => a - b);
    const threshold = ledgers[Math.floor(ledgers.length / 2)]!;

    const expected = fixtureEvents.filter((e) => e.contractId === contractId && e.ledger < threshold).length;
    const removed = await store.prune({ contractId, beforeLedger: threshold });
    assert.equal(removed, expected);

    // Other contracts keep their rows below the threshold: the ledger bound
    // alone would have taken them.
    const others = fixtureEvents.filter((e) => e.contractId !== contractId && e.ledger < threshold);
    for (const event of others.slice(0, 5)) {
      assert.ok(await store.getEvent(event.id), `${event.id} was pruned by another contract's filter`);
    }
    await store.close();
  });

  test(`[${name}] prune refuses an empty filter`, async () => {
    const store = await seeded();
    await assert.rejects(() => store.prune({}), /at least one of/);
    await assert.rejects(() => store.prune({ olderThanDays: 0 }), /positive number of days/);
    await assert.rejects(() => store.prune({ olderThanDays: -1 }), /positive number of days/);
    // Nothing was deleted on the way to refusing.
    assert.equal((await store.getStats()).eventCount, fixtureEvents.length);
    await store.close();
  });

  test(`[${name}] prune does not touch stream state`, async () => {
    const store = await seeded();
    await store.saveStreamState({ key: 'k', cursor: 'abc', ledger: 1, updatedAt: '2026-01-01T00:00:00Z' });
    await store.prune({ contractId: fixtureEvents[0]!.contractId });
    assert.deepEqual(await store.loadStreamState('k'), {
      key: 'k', cursor: 'abc', ledger: 1, updatedAt: '2026-01-01T00:00:00Z',
    });
    await store.close();
  });

  test(`[${name}] pruneBefore does not touch stream state`, async () => {
    const store = await seeded();
    await store.saveStreamState({ key: 'k', cursor: 'abc', ledger: 1, updatedAt: '2026-01-01T00:00:00Z' });
    await store.pruneBefore(Number.MAX_SAFE_INTEGER);
    assert.deepEqual(await store.loadStreamState('k'), {
      key: 'k', cursor: 'abc', ledger: 1, updatedAt: '2026-01-01T00:00:00Z',
    });
    await store.close();
  });

  test(`[${name}] stream state round-trips and upserts on the same key`, async () => {
    const store = await createStore();
    assert.equal(await store.loadStreamState('missing'), null);
    await store.saveStreamState({ key: 'k', cursor: 'c1', ledger: 1, updatedAt: '2026-01-01T00:00:00Z' });
    await store.saveStreamState({ key: 'k', cursor: 'c2', ledger: 2, updatedAt: '2026-01-02T00:00:00Z' });
    const loaded = await store.loadStreamState('k');
    assert.equal(loaded?.cursor, 'c2', 'the second save must overwrite, not add a row');
    const all = await store.listStreamStates();
    assert.equal(all.filter((s) => s.key === 'k').length, 1);
    await store.close();
  });

  test(`[${name}] transaction fee and resource usage round-trip (#359)`, async () => {
    const store = await createStore();
    const txHash = 'a'.repeat(64);
    assert.equal(await store.getTransaction(txHash), null);
    const record = {
      txHash,
      ledger: 12345,
      feeCharged: '100000',
      resourceFee: '25000',
      instructions: 123456,
      diskReadBytes: 4096,
      writeBytes: 1024,
      resultMetaXdr: 'AAAA',
      capturedAt: '2026-01-01T00:00:00Z',
    };
    await store.saveTransaction(record);
    const loaded = await store.getTransaction(txHash);
    assert.deepEqual(loaded, record);

    // A second save replaces rather than appends, and a decode error does not
    // block the fields that did decode.
    await store.saveTransaction({
      ...record,
      feeCharged: '200000',
      instructions: null,
      decodeError: 'bad resource xdr',
    });
    const updated = await store.getTransaction(txHash);
    assert.equal(updated?.feeCharged, '200000');
    assert.equal(updated?.instructions, null);
    assert.equal(updated?.decodeError, 'bad resource xdr');
    assert.equal(updated?.diskReadBytes, 4096, 'fields not touched by the update stay');
    await store.close();
  });

  test(`[${name}] transactions survive a prune of the events they emitted (#359)`, async () => {
    // A transaction record is fee/resource metadata independent of the events
    // table: pruning events does not remove the transaction, so a cost audit
    // can still see what a call cost after its event rows are gone.
    const store = await createStore();
    const txHash = fixtureEvents[0]!.txHash;
    await store.insertEvents(fixtureEvents);
    await store.saveTransaction({
      txHash,
      ledger: fixtureEvents[0]!.ledger,
      feeCharged: '50000',
      resourceFee: null,
      instructions: 100,
      diskReadBytes: 10,
      writeBytes: 5,
      resultMetaXdr: null,
      capturedAt: '2026-01-01T00:00:00Z',
    });
    await store.pruneBefore(Number.MAX_SAFE_INTEGER);
    assert.ok(await store.getTransaction(txHash), 'pruning events must not delete transaction rows');
    await store.close();
  });

  test(`[${name}] a failed stream keeps its error until its next save (#352)`, async () => {
    const store = await createStore();
    await store.saveStreamState({ key: 'k', cursor: 'c1', ledger: 1, updatedAt: '2026-01-01T00:00:00Z' });
    await store.saveStreamState({
      key: 'k', cursor: 'c1', ledger: 1, updatedAt: '2026-01-01T00:00:00Z',
      failedAt: '2026-01-02T00:00:00Z', lastError: 'invalid filter',
    });
    assert.deepEqual(await store.loadStreamState('k'), {
      key: 'k', cursor: 'c1', ledger: 1, updatedAt: '2026-01-01T00:00:00Z',
      failedAt: '2026-01-02T00:00:00Z', lastError: 'invalid filter',
    });
    assert.equal((await store.listStreamStates()).find((s) => s.key === 'k')?.lastError, 'invalid filter');
    // A restarted indexer that saves a position again clears the failure.
    await store.saveStreamState({ key: 'k', cursor: 'c2', ledger: 2, updatedAt: '2026-01-03T00:00:00Z' });
    assert.deepEqual(await store.loadStreamState('k'), {
      key: 'k', cursor: 'c2', ledger: 2, updatedAt: '2026-01-03T00:00:00Z',
    });
    await store.close();
  });

  test(`[${name}] ingest gaps upsert on stream and first ledger, and list in order (#345)`, async () => {
    const store = await createStore();
    assert.deepEqual(await store.listIngestGaps(), []);
    const gap = {
      streamKey: 'k:B', contractId: 'B', fromLedger: 100, toLedger: 199,
      detectedAt: '2026-01-01T00:00:00Z', backfilled: false,
    };
    await store.recordIngestGap(gap);
    await store.recordIngestGap({ ...gap, streamKey: 'k:A', contractId: 'A', fromLedger: 500, toLedger: 599 });
    await store.recordIngestGap({ ...gap, streamKey: 'k:A', contractId: 'A', fromLedger: 50, toLedger: 60 });
    // Reporting the same gap again — once backfilled — updates it in place
    // and keeps the first detection time.
    await store.recordIngestGap({ ...gap, detectedAt: '2026-02-01T00:00:00Z', backfilled: true });
    assert.deepEqual(
      (await store.listIngestGaps()).map((g) => [g.streamKey, g.fromLedger, g.toLedger, g.backfilled, g.detectedAt]),
      [
        ['k:A', 50, 60, false, '2026-01-01T00:00:00Z'],
        ['k:A', 500, 599, false, '2026-01-01T00:00:00Z'],
        ['k:B', 100, 199, true, '2026-01-01T00:00:00Z'],
      ],
    );
    await store.close();
  });

  test(`[${name}] contract specs round-trip, upsert, and list without their entries`, async () => {
    const store = await createStore();
    const id = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
    assert.equal(await store.getContractSpec(id), null);
    await store.saveContractSpec({
      contractId: id, source: 'none', entriesXdr: [], eventCount: 0,
      error: 'contract instance not found', fetchedAt: '2026-01-01T00:00:00Z',
    });
    await store.saveContractSpec({
      contractId: id, source: 'wasm', wasmHash: 'ab'.repeat(32), entriesXdr: ['AAAA', 'BBBB'],
      eventCount: 2, fetchedAt: '2026-01-02T00:00:00Z',
    });
    const loaded = await store.getContractSpec(id);
    assert.equal(loaded?.source, 'wasm', 'the second save must overwrite, not add a row');
    assert.deepEqual(loaded?.entriesXdr, ['AAAA', 'BBBB']);
    assert.equal(loaded?.error, undefined, 'a successful refresh clears the old error');
    const all = await store.listContractSpecs();
    assert.equal(all.length, 1);
    assert.ok(!('entriesXdr' in all[0]!), 'the listing must not carry the (large) entries');
    await store.close();
  });

  test(`[${name}] contract specs keep one version per Wasm hash (#157)`, async () => {
    const store = await createStore();
    const id = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
    const v1 = {
      contractId: id, source: 'wasm' as const, wasmHash: '11'.repeat(32), entriesXdr: ['AAAA'],
      eventCount: 1, fetchedAt: '2026-01-01T00:00:00Z',
    };
    const v2 = { ...v1, wasmHash: '22'.repeat(32), entriesXdr: ['BBBB'], fetchedAt: '2026-01-02T00:00:00Z' };
    assert.deepEqual(await store.listContractSpecVersions(id), []);

    await store.saveContractSpec(v1);
    await store.saveContractSpec(v1);
    await store.saveContractSpec({ ...v2, fromLedger: 500 });
    assert.deepEqual(
      (await store.listContractSpecVersions(id)).map((v) => [v.fromLedger, v.wasmHash, v.entriesXdr]),
      [[0, v1.wasmHash, ['AAAA']], [500, v2.wasmHash, ['BBBB']]],
      'a re-save of the same Wasm adds nothing; a new hash starts a version',
    );
    assert.equal((await store.getContractSpec(id))?.wasmHash, v2.wasmHash);

    // An older Wasm learned about later joins the history without becoming current.
    await store.saveContractSpec({ ...v1, wasmHash: '33'.repeat(32), fromLedger: 100 });
    assert.deepEqual((await store.listContractSpecVersions(id)).map((v) => v.fromLedger), [0, 100, 500]);
    assert.equal((await store.getContractSpec(id))?.wasmHash, v2.wasmHash);
    assert.equal((await store.listContractSpecs()).length, 1, 'still one current record per contract');
    await store.close();
  });

  test(`[${name}] an upgrade saved with no ledger starts after the newest stored event (#157)`, async () => {
    const store = await seeded();
    const last = Math.max(...fixtureEvents.filter((e) => e.contractId === someContract).map((e) => e.ledger));
    const v1 = {
      contractId: someContract, source: 'wasm' as const, wasmHash: '44'.repeat(32), entriesXdr: [],
      eventCount: 0, fetchedAt: '2026-01-01T00:00:00Z',
    };
    await store.saveContractSpec(v1);
    await store.saveContractSpec({ ...v1, wasmHash: '55'.repeat(32) });
    assert.deepEqual(
      (await store.listContractSpecVersions(someContract)).map((v) => v.fromLedger),
      [0, last + 1],
    );
    await store.close();
  });

  test(`[${name}] checkIntegrity reports nothing on a freshly-inserted store`, async () => {
    const store = await seeded();
    assert.deepEqual(await store.checkIntegrity(), []);
    await store.close();
  });

  test(`[${name}] redecode() with no failed rows changes nothing`, async () => {
    const store = await seeded();
    const before = await store.queryEvents({ limit: 1000 });
    const rewritten = await store.redecode();
    assert.equal(rewritten, 0);
    const after = await store.queryEvents({ limit: 1000 });
    assert.deepEqual(after.events, before.events);
    await store.close();
  });

  test(`[${name}] healthCheck reports ok on a freshly-migrated store`, async () => {
    const store = await createStore();
    const health = await store.healthCheck();
    assert.equal(health.ok, true);
    await store.close();
  });

  test(`[${name}] exportSnapshot / importSnapshot round-trips the full event set`, async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const dir = await mkdtemp(join(tmpdir(), 'event-store-suite-'));
    const path = join(dir, 'snapshot.ndjson');
    try {
      const source = await seeded();
      const exported = await source.exportSnapshot(path);
      assert.equal(exported, fixtureEvents.length);
      await source.close();

      const target = await createStore();
      const imported = await target.importSnapshot(path);
      assert.equal(imported, fixtureEvents.length);
      const page = await target.queryEvents({ limit: 1000, order: 'asc' });
      assert.equal(page.events.length, fixtureEvents.length);
      await target.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test(`[${name}] exportSnapshot writes only events matching the filter (#155)`, async () => {
    const { mkdtemp, rm, readFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const dir = await mkdtemp(join(tmpdir(), 'event-store-suite-'));
    const path = join(dir, 'subset.ndjson');
    try {
      const source = await seeded();
      const expected = fixtureEvents.filter((e) => e.contractId === someContract);
      const exported = await source.exportSnapshot(path, { contractId: someContract });
      assert.equal(exported, expected.length);
      // The file itself must contain only that contract's events — this is
      // what `lens export -c` hands back to the user.
      const lines = (await readFile(path, 'utf8'))
        .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { contractId: string });
      assert.equal(lines.length, expected.length);
      assert.ok(lines.every((e) => e.contractId === someContract));

      // Ledger range applies the same query semantics as queryEvents.
      const ledgers = fixtureEvents.map((e) => e.ledger).sort((a, b) => a - b);
      const lo = ledgers[Math.floor(ledgers.length / 3)]!;
      const hi = ledgers[Math.floor((ledgers.length * 2) / 3)]!;
      const rangedPath = join(dir, 'ranged.ndjson');
      const rangedCount = await source.exportSnapshot(rangedPath, { fromLedger: lo, toLedger: hi });
      const rlines = (await readFile(rangedPath, 'utf8'))
        .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { ledger: number });
      assert.equal(rangedCount, fixtureEvents.filter((e) => e.ledger >= lo && e.ledger <= hi).length);
      assert.equal(rlines.length, rangedCount);
      assert.ok(rlines.every((e) => e.ledger >= lo && e.ledger <= hi));
      await source.close();

      // The subset snapshot re-imports into an empty store intact.
      const target = await createStore();
      const imported = await target.importSnapshot(path);
      assert.equal(imported, expected.length);
      await target.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test(`[${name}] a filter on a topic past the fourth position finds the event (#164)`, async () => {
    const store = await seeded();
    const deep = fixtureEvents.find((e) => e.topic.length >= 5);
    assert.ok(deep, 'fixtureEvents needs an event with at least 5 topics');
    const page = await store.queryEvents({ topics: [null, null, null, null, null, ], limit: 1000 });
    const probe = (await store.getEvent(deep.id))!;
    const value = (probe.topics[4] as { value: unknown }).value;
    const hit = await store.queryEvents({ topics: [null, null, null, null, String(value)], limit: 1000 });
    assert.ok(hit.events.some((e) => e.id === deep.id), 'the 5-topic event is returned');
    assert.ok(hit.events.every((e) => e.topics[4] && String((e.topics[4] as { value: unknown }).value) === String(value)));
    const miss = await store.queryEvents({ topics: [null, null, null, null, 'no-such-topic'] });
    assert.equal(miss.events.length, 0);
    assert.ok(page.events.length > 0);
    await store.close();
  });

  test(`[${name}] a typed topic filter tells a symbol from a string (#146)`, async () => {
    const store = await createStore();
    const SYMBOL_TRANSFER = 'AAAADwAAAAh0cmFuc2Zlcg==';
    const STRING_TRANSFER = 'AAAADgAAAAh0cmFuc2Zlcg==';
    const base = fixtureEvents.find((e) => e.topic[0] === SYMBOL_TRANSFER);
    assert.ok(base, 'fixtureEvents needs a symbol transfer event');
    // Same event with the first topic re-encoded as the string "transfer",
    // under an id no fixture event uses.
    const asString: RawEventInput = { ...base, id: `${base.id.slice(0, -10)}9999999999`, topic: [STRING_TRANSFER, ...base.topic.slice(1)] };
    await store.insertEvents([base, asString]);

    const untyped = await store.queryEvents({ topics: ['transfer'], limit: 1000 });
    assert.deepEqual(untyped.events.map((e) => e.id).sort(), [base.id, asString.id].sort(),
      'an untyped filter still matches both, exactly as before');

    const symbol = await store.queryEvents({ topics: ['transfer'], topicTypes: ['symbol'], limit: 1000 });
    assert.deepEqual(symbol.events.map((e) => e.id), [base.id]);

    const string = await store.queryEvents({ topics: ['transfer'], topicTypes: ['string'], limit: 1000 });
    assert.deepEqual(string.events.map((e) => e.id), [asString.id]);

    // A type with no value matches any value of that type at that position.
    const anyString = await store.queryEvents({ topicTypes: ['string'], limit: 1000 });
    assert.deepEqual(anyString.events.map((e) => e.id), [asString.id]);

    // Positions are independent: the sender is an address, not a symbol.
    const wrong = await store.queryEvents({ topicTypes: [null, 'symbol'], limit: 1000 });
    assert.equal(wrong.events.length, 0);
    await store.close();
  });

  test(`[${name}] a deep topic filter can be typed too (#146)`, async () => {
    const store = await seeded();
    const deep = fixtureEvents.find((e) => e.topic.length >= 5);
    assert.ok(deep, 'fixtureEvents needs an event with at least 5 topics');
    const probe = (await store.getEvent(deep.id))!;
    const topic = probe.topics[4]!;
    const value = String((topic as { value: unknown }).value);
    const hit = await store.queryEvents({ topics: [null, null, null, null, value], topicTypes: [null, null, null, null, topic.type], limit: 1000 });
    assert.ok(hit.events.some((e) => e.id === deep.id));
    const miss = await store.queryEvents({ topics: [null, null, null, null, value], topicTypes: [null, null, null, null, 'no-such-type'], limit: 1000 });
    assert.equal(miss.events.length, 0);
    await store.close();
  });

  test(`[${name}] addressPosition narrows an address filter to one position (#147)`, async () => {
    const store = await seeded();
    // Pick an address that is the sender of one transfer and the recipient of
    // another, so "anywhere" and "as sender" must give different answers.
    const decoded = await Promise.all(fixtureEvents.map((e) => store.getEvent(e.id)));
    const transfers = decoded.filter((e) => e && e.topics[0]?.type === 'symbol' && e.topics[0].value === 'transfer');
    const senders = new Set(transfers.map((e) => e!.topics[1]?.value));
    const both = transfers.map((e) => e!.topics[2]?.value).find((a) => typeof a === 'string' && senders.has(a));
    assert.ok(typeof both === 'string', 'fixtureEvents needs an address that both sends and receives');

    const anywhere = await store.queryEvents({ address: both, limit: 1000 });
    const asSender = await store.queryEvents({ address: both, addressPosition: 'topic1', limit: 1000 });
    const asRecipient = await store.queryEvents({ address: both, addressPosition: 'topic2', limit: 1000 });

    assert.ok(asSender.events.length > 0);
    assert.ok(asSender.events.every((e) => e.topics[1]?.value === both), 'every topic1 hit has it as the sender');
    assert.ok(asRecipient.events.every((e) => e.topics[2]?.value === both), 'every topic2 hit has it as the recipient');
    assert.ok(asRecipient.events.length > 0);
    assert.ok(anywhere.events.length > asSender.events.length, 'the unpositioned filter is still the union');
    await store.close();
  });

  test(`[${name}] indexedAfter returns only events indexed after the timestamp (#165)`, async () => {
    const store = await createStore();
    const half = Math.floor(fixtureEvents.length / 2);
    await store.insertEvents(fixtureEvents.slice(0, half));
    await new Promise((r) => setTimeout(r, 20));
    const cutoff = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 20));
    await store.insertEvents(fixtureEvents.slice(half));
    const page = await store.queryEvents({ indexedAfter: cutoff, limit: 1000 });
    const second = new Set(fixtureEvents.slice(half).map((e) => e.id));
    assert.equal(page.events.length, second.size);
    assert.ok(page.events.every((e) => second.has(e.id)));
    await store.close();
  });

  test(`[${name}] the daily rollup equals a rebuild and a raw recount, through replays and prunes (#400)`, async () => {
    const store = await createStore();
    const half = Math.floor(fixtureEvents.length / 2);
    await store.insertEvents(fixtureEvents.slice(0, half));
    await store.insertEvents(fixtureEvents.slice(half));
    await store.insertEvents(fixtureEvents.slice(0, 3)); // a replayed batch must not double count
    const ledgers = [...new Set(fixtureEvents.map((e) => e.ledger))].sort((a, b) => a - b);
    await store.pruneBefore(ledgers[1]!);

    const incremental = await store.listDailyRollup();
    assert.ok(incremental.length > 0);
    const total = incremental.reduce((sum, row) => sum + row.count, 0);
    assert.equal(total, (await store.getStats()).eventCount);

    assert.equal(await store.rebuildDailyRollup(), incremental.length);
    assert.deepEqual(await store.listDailyRollup(), incremental, 'rebuild gives the same rows as incremental updates');

    for (const contractId of contractIds) {
      // fromLedger: 0 matches everything but forces the raw-row path.
      const raw = await store.countByTimeBucket({ contractId, fromLedger: 0 }, 'day');
      assert.deepEqual(await store.countByTimeBucket({ contractId }, 'day'), raw);
    }
    const topics = await store.countByTopic(1000);
    for (const { topic, count } of topics) {
      const page = await store.queryEvents({ topics: [topic], limit: 1000 });
      assert.equal(count, page.total, `countByTopic for ${topic}`);
    }
    await store.close();
  });

  test(`[${name}] every freshly inserted batch passes its checksum, including after a prune (#395)`, async () => {
    const store = await seeded();
    await store.insertEvents(fixtureEvents.slice(0, 2)); // replay: nothing new, no new batch
    const ledgers = [...new Set(fixtureEvents.map((e) => e.ledger))].sort((a, b) => a - b);
    await store.pruneBefore(ledgers[1]!);
    const batchProblems = (await store.checkIntegrity()).filter((p) => p.kind === 'batch');
    assert.deepEqual(batchProblems, []);
    await store.close();
  });

  test(`[${name}] a hidden contract leaves lists and default queries, but keeps its rows (#389)`, async () => {
    const store = await seeded();
    const hidden = someContract;
    const ownRows = fixtureEvents.filter((e) => e.contractId === hidden).length;
    const before = await store.queryEvents({ limit: 1000 });

    assert.equal(await store.hideContract(hidden), true);
    assert.equal(await store.hideContract(hidden), false, 'hiding twice is a no-op');
    assert.deepEqual((await store.listHiddenContracts()).map((h) => h.contractId), [hidden]);

    assert.ok(!(await store.listContracts(1000)).some((c) => c.contractId === hidden));
    assert.ok(!(await store.listContractsPage(1000)).contracts.some((c) => c.contractId === hidden));
    const page = await store.queryEvents({ limit: 1000 });
    assert.ok(page.events.every((e) => e.contractId !== hidden));
    // Row counts, not `total`: a pooled store's workers cache totals briefly.
    assert.equal(page.events.length, before.events.length - ownRows);
    assert.equal(
      (await store.countByTimeBucket({}, 'day')).reduce((sum, b) => sum + b.count, 0),
      before.events.length - ownRows,
      'day buckets leave it out too',
    );

    // Naming it, or asking for hidden contracts, still finds every row.
    assert.equal((await store.queryEvents({ contractId: hidden, limit: 1000 })).events.length, ownRows);
    assert.equal((await store.queryEvents({ includeHidden: true, limit: 1000 })).events.length, before.events.length);
    assert.equal((await store.getStats()).eventCount, fixtureEvents.length, 'no rows were deleted');

    assert.equal(await store.unhideContract(hidden), true);
    assert.equal(await store.unhideContract(hidden), false);
    assert.equal((await store.queryEvents({ limit: 1000 })).events.length, before.events.length);
    assert.ok((await store.listContracts(1000)).some((c) => c.contractId === hidden));
    await store.close();
  });

  test(`[${name}] archive, delete, import gives back exactly the same rows (#390)`, async () => {
    const store = await seeded();
    const original = await digestStore(store);
    const ledgers = [...new Set(fixtureEvents.map((e) => e.ledger))].sort((a, b) => a - b);
    const cutoff = ledgers[Math.floor(ledgers.length / 2)]!;
    const older = fixtureEvents.filter((e) => e.ledger < cutoff);
    assert.ok(older.length > 0);
    await store.hideContract(older[0]!.contractId); // hidden rows are archived too

    const dir = await mkdtemp(join(tmpdir(), 'lens-archive-'));
    try {
      const result = await archiveAndPrune(store, dir, { beforeLedger: cutoff }, { batchSize: 7 });
      assert.equal(result.archived, older.length);
      assert.equal(result.deleted, older.length);
      assert.equal((await store.getStats()).eventCount, fixtureEvents.length - older.length);
      const files = await listArchiveFiles(dir);
      assert.deepEqual(files, result.files);
      for (const contractId of new Set(older.map((e) => e.contractId))) {
        const months = await readdir(join(dir, contractId));
        assert.ok(months.every((m) => /^\d{4}-\d{2}\.ndjson\.gz$/.test(m)), 'one file per contract and month');
      }

      const imported = await importArchive(store, dir);
      assert.equal(imported.read, older.length);
      assert.equal(imported.inserted, older.length);
      assert.deepEqual(await digestStore(store), original, 'row count and raw-XDR checksum match the original');
      const again = await importArchive(store, dir);
      assert.equal(again.inserted, 0, 'importing twice is harmless');
    } finally {
      await rm(dir, { recursive: true, force: true });
      await store.close();
    }
  });

  test(`[${name}] getStats({ perContract }) reports rows and approximate bytes per contract (#387)`, async () => {
    const store = await seeded();
    const plain = await store.getStats();
    assert.equal(plain.perContract, undefined, 'only computed when asked for');
    const stats = await store.getStats({ perContract: true });
    assert.ok(stats.perContract && stats.perContract.length > 0);
    assert.ok(stats.perContractComputedAt);
    const expected = new Map<string, number>();
    for (const e of fixtureEvents) expected.set(e.contractId, (expected.get(e.contractId) ?? 0) + 1);
    assert.equal(stats.perContract.length, Math.min(expected.size, 50));
    for (const row of stats.perContract) {
      assert.equal(row.eventCount, expected.get(row.contractId), `row count for ${row.contractId}`);
      assert.ok(row.approxBytes > 0);
    }
    for (let i = 1; i < stats.perContract.length; i++) {
      assert.ok(stats.perContract[i - 1]!.approxBytes >= stats.perContract[i]!.approxBytes, 'largest first');
    }
    await store.close();
  });

  test(`[${name}] a row that failed to decode keeps a short reason (#388)`, async () => {
    const store = await createStore();
    const base = fixtureEvents[0]!;
    const broken = { ...base, id: '9999999999999999999-0000000001', value: 'AAAA'.repeat(600) + '!!' };
    await store.insertEvents([broken]);
    const stored = await store.getEvent(broken.id);
    assert.ok(stored?.decodeError, 'the reason is stored');
    assert.match(stored.decodeError, /^value: /);
    assert.ok(stored.decodeError.length <= 500, 'capped at 500 characters');
    assert.equal((await store.getStats()).decodeErrorCount, 1);
    await store.close();
  });

  const typed = options.typed;
  if (typed) {
    async function typedSeeded(): Promise<EventStore> {
      const store = await typed!.createStore();
      for (const spec of typed!.specs) await store.saveContractSpec(spec);
      await store.insertEvents(fixtureEvents);
      return store;
    }

    test(`[${name}] listTypedFieldValues returns capped, paginated distinct values with counts (#399)`, async () => {
      const record = typed.specs.find((spec) => spec.contractId === typed.contractId)!;
      const decoder = decoderFromRecord(record);
      const expected = new Map<string, number>();
      for (const raw of fixtureEvents) {
        if (raw.contractId !== typed.contractId) continue;
        const event = decodeEvent(raw);
        if (topicKey(event.topics[0]) !== typed.eventName) continue;
        for (const field of decodeTypedFields(decoder, event)) {
          if (field.name === typed.valueField) expected.set(field.textValue, (expected.get(field.textValue) ?? 0) + 1);
        }
      }
      assert.ok(expected.size >= 2, 'fixture needs at least two distinct values');

      const store = await typedSeeded();
      const seen: { value: string; count: number }[] = [];
      let cursor: string | undefined;
      do {
        const page = await store.listTypedFieldValues({
          contractId: typed.contractId,
          eventName: typed.eventName,
          field: typed.valueField,
          limit: 1,
          cursor,
        });
        assert.ok(page.values.length <= 1);
        seen.push(...page.values);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      assert.deepEqual(new Map(seen.map((v) => [v.value, v.count])), expected);
      for (let i = 1; i < seen.length; i++) {
        assert.ok(seen[i - 1]!.count >= seen[i]!.count, 'most common first');
      }
      const all = await store.listTypedFieldValues({
        contractId: typed.contractId,
        eventName: typed.eventName,
        field: typed.valueField,
        limit: 10_000,
      });
      assert.ok(all.values.length <= 100, 'limit is capped');
      await store.close();
    });

    test(`[${name}] i128 amounts round-trip exactly and range filters hold at the boundaries (#396, #397)`, async () => {
      const TRANSFER = 'AAAADwAAAAh0cmFuc2Zlcg==';
      const template = fixtureEvents.find(
        (e) => e.contractId === typed.contractId && e.topic[0] === TRANSFER && e.value.startsWith('AAAACg'),
      );
      assert.ok(template, 'fixture needs an i128 SAC transfer');
      const MAX = (1n << 127n) - 1n;
      const MIN = -(1n << 127n);
      const amounts = [MIN, MIN + 1n, -1n, 0n, 1n, 1n << 63n, MAX - 1n, MAX];
      const events = amounts.map((amount, i) => ({
        ...template,
        id: `0099000000000000000-${String(i).padStart(10, '0')}`,
        value: nativeToScVal(amount, { type: 'i128' }).toXDR('base64'),
      }));
      const store = await typed.createStore();
      for (const spec of typed.specs) await store.saveContractSpec(spec);
      await store.insertEvents(events);

      const idsOf = async (bounds: Record<string, string>): Promise<bigint[]> => {
        const page = await store.queryEvents({ contractId: typed.contractId, typedField: 'amount', ...bounds, limit: 100, order: 'asc' });
        return page.events.map((e) => amounts[Number(e.id.slice(-10))]!);
      };
      // Round trip: the stored exact value finds exactly its event.
      for (const amount of [MIN, MAX, 1n << 63n]) {
        assert.deepEqual(await idsOf({ typedValue: amount.toString() }), [amount]);
        assert.deepEqual(await idsOf({ typedGte: amount.toString(), typedLte: amount.toString() }), [amount]);
      }
      assert.deepEqual(await idsOf({ typedGt: (MAX - 1n).toString() }), [MAX]);
      assert.deepEqual(await idsOf({ typedGte: (MAX - 1n).toString() }), [MAX - 1n, MAX]);
      assert.deepEqual(await idsOf({ typedLt: (MIN + 1n).toString() }), [MIN]);
      assert.deepEqual(await idsOf({ typedLte: (MIN + 1n).toString() }), [MIN, MIN + 1n]);
      assert.deepEqual(await idsOf({ typedGt: '-1', typedLt: '1' }), [0n]);
      assert.deepEqual(await idsOf({ typedGte: (1n << 63n).toString() }), [1n << 63n, MAX - 1n, MAX], 'past 64 bits');
      assert.deepEqual(await idsOf({ typedLt: '0' }), [MIN, MIN + 1n, -1n]);
      assert.deepEqual(await idsOf({ typedLte: ((1n << 128n) - 1n).toString() }), amounts, 'u128 max is a valid bound');
      await assert.rejects(() => idsOf({ typedGt: (1n << 128n).toString() }), /128-bit/);
      await assert.rejects(() => idsOf({ typedLt: (MIN - 1n).toString() }), /128-bit/);
      await store.close();
    });

    for (const [label, field, sortTypedAs] of [
      ['numeric', typed.numericField, 'numeric'],
      ['text', typed.valueField, 'text'],
    ] as const) {
      test(`[${name}] sorting by a ${label} typed field pages stably through ties (#398)`, async () => {
        const store = await typedSeeded();
        for (const order of ['asc', 'desc'] as const) {
          const whole = await store.queryEvents({ sortTypedField: field, sortTypedAs, order, limit: 1000 });
          assert.ok(whole.events.length > 3);
          const walked: string[] = [];
          let cursor: string | undefined;
          do {
            const page = await store.queryEvents({ sortTypedField: field, sortTypedAs, order, limit: 3, cursor });
            walked.push(...page.events.map((e) => e.id));
            cursor = page.nextCursor ?? undefined;
          } while (cursor);
          assert.deepEqual(walked, whole.events.map((e) => e.id), 'paging visits every row once, in order');

          const record = new Map(typed.specs.map((spec) => [spec.contractId, decoderFromRecord(spec)]));
          const keyOf = (id: string): string => {
            const event = whole.events.find((e) => e.id === id)!;
            const row = decodeTypedFields(record.get(event.contractId) ?? null, event).find((f) => f.name === field)!;
            return sortTypedAs === 'numeric' ? row.numericValue! : row.textValue;
          };
          let ties = 0;
          for (let i = 1; i < walked.length; i++) {
            const a = keyOf(walked[i - 1]!);
            const b = keyOf(walked[i]!);
            if (a !== b) {
              if (sortTypedAs === 'numeric') {
                assert.ok(order === 'asc' ? BigInt(a) < BigInt(b) : BigInt(a) > BigInt(b), 'ordered by value');
              }
              continue;
            }
            ties++;
            assert.ok(order === 'asc' ? walked[i - 1]! < walked[i]! : walked[i - 1]! > walked[i]!, 'ties by event id');
          }
          if (sortTypedAs === 'text') assert.ok(ties > 0, 'the fixture has tied values to page through');
        }
        await assert.rejects(() => store.queryEvents({ sortTypedField: field, cursor: 'not-a-cursor' }));
        await store.close();
      });
    }
  }

  test(`[${name}] close() does not throw`, async () => {
    const store = await createStore();
    await assert.doesNotReject(() => store.close());
  });
}
