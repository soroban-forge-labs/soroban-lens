import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Address, StrKey, xdr } from '@stellar/stellar-sdk';
import {
  EventPoller,
  FactorySpecError,
  FileFactoryChildStore,
  MemoryCursorStore,
  MemoryFactoryChildStore,
  childFromEvent,
  parseFactorySpec,
  parseFactorySpecs,
} from '../dist/index.js';

const FACTORY = StrKey.encodeContract(Buffer.alloc(32, 1));
const CHILD = StrKey.encodeContract(Buffer.alloc(32, 2));
const CHILD_2 = StrKey.encodeContract(Buffer.alloc(32, 3));
const ACCOUNT = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 4));

const b64 = (scVal) => scVal.toXDR('base64');
const sym = (s) => b64(xdr.ScVal.scvSymbol(s));
const addr = (a) => new Address(a).toScVal();
const map = (entries) => xdr.ScVal.scvMap(
  Object.entries(entries).map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })),
);

let seq = 0;
function ev(contractId, ledger, topic, value) {
  seq++;
  return {
    id: `${String(ledger).padStart(19, '0')}-${String(seq).padStart(10, '0')}`,
    type: 'contract', ledger, ledgerClosedAt: '2026-09-15T19:22:52Z', contractId,
    topic, value: b64(value), txHash: 'ab'.repeat(32),
    transactionIndex: 0, operationIndex: 0, inSuccessfulContractCall: true,
  };
}

/** The factory announces CHILD at ledger 200, as an AMM factory announces a new pair. */
const announcement = ev(FACTORY, 200, [sym('pair_created')], map({ pair: addr(CHILD), fee: xdr.ScVal.scvU32(30) }));

/**
 * Fixture: the pages each contract's stream sees, in order. A scripted RPC
 * that answers by the contract in the request's filter, so a test can see
 * which streams exist and where each one started.
 */
const FIXTURE = {
  [FACTORY]: [{ events: [ev(FACTORY, 150, [sym('init')], xdr.ScVal.scvVoid()), announcement], cursor: 'f1' }],
  [CHILD]: [
    { events: [ev(CHILD, 200, [sym('mint')], xdr.ScVal.scvU32(1)), ev(CHILD, 205, [sym('swap')], xdr.ScVal.scvU32(2))], cursor: 'c1' },
  ],
};

function fixtureClient(fixture = FIXTURE, retention = { latestLedger: 500, oldestLedger: 100 }) {
  const served = new Map();
  return {
    rpcUrl: 'https://rpc.example',
    requests: [],
    /** The cursor last handed out per contract. */
    lastCursor: {},
    async retention() { return retention; },
    async getEvents(args) {
      const contract = args.filters[0].contractIds?.[0] ?? '*';
      this.requests.push({ contract, ...args });
      const pages = fixture[contract] ?? [];
      const i = served.get(contract) ?? 0;
      served.set(contract, i + 1);
      const page = pages[i] ?? { events: [], cursor: `${contract}-idle-${i}` };
      this.lastCursor[contract] = page.cursor;
      return { latestLedger: retention.latestLedger, oldestLedger: retention.oldestLedger, ...page };
    },
  };
}

async function drain(poller) {
  const events = [];
  for await (const batch of poller.stream()) events.push(...batch.events);
  return events;
}

function poller(client, deps, rounds = 3) {
  const abort = new AbortController();
  let sleeps = 0;
  return new EventPoller({ contractIds: [FACTORY], startLedger: 100 }, {
    client, signal: abort.signal,
    sleep: async () => { if (++sleeps >= rounds) abort.abort(); },
    ...deps,
  });
}

const FACTORY_SPEC = `${FACTORY}:sym:pair_created:pair`;

// ── #355 configuration ────────────────────────────────────────────────────────

test('a factory spec names the contract, the announcing topic and the child field', () => {
  assert.deepEqual(parseFactorySpec(FACTORY_SPEC), { contractId: FACTORY, topic: sym('pair_created'), field: 'pair' });
  assert.equal(parseFactorySpec(`${FACTORY}:${sym('deployed')}:topic[1]`).field, 'topic[1]');
  assert.equal(parseFactorySpecs(` ${FACTORY_SPEC} , ${FACTORY}:sym:new:value`).length, 2);
  assert.deepEqual(parseFactorySpecs(undefined), []);
  for (const bad of ['', 'nope', `${FACTORY}:pair`, `CBAD:sym:x:pair`, `${FACTORY}:*:pair`, `${FACTORY}:sym:x:topic[x]`]) {
    assert.throws(() => parseFactorySpec(bad), FactorySpecError, bad);
  }
});

test('the child address is read from a map key, the whole value, or a topic segment', () => {
  const factory = parseFactorySpec(FACTORY_SPEC);
  assert.equal(childFromEvent(announcement, factory), CHILD);

  const asValue = ev(FACTORY, 1, [sym('created')], addr(CHILD_2));
  assert.equal(childFromEvent(asValue, parseFactorySpec(`${FACTORY}:sym:created:value`)), CHILD_2);

  const inTopic = ev(FACTORY, 1, [sym('created'), b64(addr(CHILD_2))], xdr.ScVal.scvVoid());
  assert.equal(childFromEvent(inTopic, parseFactorySpec(`${FACTORY}:sym:created:topic[1]`)), CHILD_2);
});

test('anything but the factory announcement with a contract address yields no child', () => {
  const factory = parseFactorySpec(FACTORY_SPEC);
  const cases = {
    'another contract': ev(CHILD, 1, [sym('pair_created')], map({ pair: addr(CHILD_2) })),
    'another topic': ev(FACTORY, 1, [sym('swap')], map({ pair: addr(CHILD_2) })),
    'field missing': ev(FACTORY, 1, [sym('pair_created')], map({ other: addr(CHILD_2) })),
    'an account, not a contract': ev(FACTORY, 1, [sym('pair_created')], map({ pair: addr(ACCOUNT) })),
    'value not a map': ev(FACTORY, 1, [sym('pair_created')], xdr.ScVal.scvU32(7)),
    'undecodable value': { ...announcement, value: '!!not-xdr!!' },
  };
  for (const [name, event] of Object.entries(cases)) assert.equal(childFromEvent(event, factory), undefined, name);
});

// ── #355 following children ───────────────────────────────────────────────────

test('a factory event spawns a stream for the new contract from its creation ledger', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-factory-'));
  try {
    const client = fixtureClient();
    const logs = [];
    const children = new FileFactoryChildStore(join(dir, 'factory-children.json'));
    const events = await drain(poller(client, {
      cursors: new MemoryCursorStore(), factories: [parseFactorySpec(FACTORY_SPEC)], factoryChildren: children,
      log: (m) => logs.push(m),
    }));

    // The child's stream started exactly at the announcing ledger.
    const childRequests = client.requests.filter((r) => r.contract === CHILD);
    assert.equal(childRequests[0].startLedger, 200);
    assert.equal(childRequests[0].cursor, undefined);
    // And its events came through alongside the factory's.
    assert.deepEqual(
      events.filter((e) => e.contractId === CHILD).map((e) => e.ledger),
      [200, 205],
    );
    assert.ok(logs.some((m) => m.includes(`following ${CHILD}, deployed by factory ${FACTORY} at ledger 200`)));

    // Persisted, with where it came from.
    const saved = JSON.parse(await readFile(children.path, 'utf8'));
    assert.deepEqual(saved.children, [{ contractId: CHILD, factoryId: FACTORY, ledger: 200, eventId: announcement.id }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('children survive a restart: the child resumes from its own cursor', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lens-factory-'));
  try {
    const cursors = new MemoryCursorStore();
    const path = join(dir, 'factory-children.json');
    const factories = [parseFactorySpec(FACTORY_SPEC)];
    const first = fixtureClient();
    await drain(poller(first, { cursors, factories, factoryChildren: new FileFactoryChildStore(path) }));

    // A new process: fresh client, same stores. The factory has nothing new.
    const restarted = fixtureClient({ [FACTORY]: [], [CHILD]: [] });
    const logs = [];
    await drain(poller(restarted, {
      cursors, factories, factoryChildren: new FileFactoryChildStore(path), log: (m) => logs.push(m),
    }, 1));
    const childRequests = restarted.requests.filter((r) => r.contract === CHILD);
    assert.ok(childRequests.length > 0, 'the child is polled again without its announcement being replayed');
    assert.equal(childRequests[0].cursor, first.lastCursor[CHILD], 'from where it left off');
    assert.ok(first.lastCursor[CHILD]);
    assert.equal(childRequests[0].startLedger, undefined);
    assert.ok(logs.some((m) => m.startsWith(`following ${CHILD}`)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a child remembered without a cursor starts at its creation ledger, clamped into retention', async () => {
  const children = new MemoryFactoryChildStore();
  await children.add({ contractId: CHILD, factoryId: FACTORY, ledger: 50, eventId: 'x' });
  const client = fixtureClient({ [FACTORY]: [], [CHILD]: [] }, { latestLedger: 500, oldestLedger: 120 });
  await drain(poller(client, { cursors: new MemoryCursorStore(), factories: [parseFactorySpec(FACTORY_SPEC)], factoryChildren: children }, 1));
  assert.equal(client.requests.find((r) => r.contract === CHILD).startLedger, 120);
});

test('an announcement seen twice spawns one stream and one record', async () => {
  const children = new MemoryFactoryChildStore();
  const fixture = {
    [FACTORY]: [
      { events: [announcement], cursor: 'f1' },
      // A replayed page and a second factory event naming the same child.
      { events: [announcement, ev(FACTORY, 210, [sym('pair_created')], map({ pair: addr(CHILD) }))], cursor: 'f2' },
    ],
    [CHILD]: [],
  };
  const client = fixtureClient(fixture);
  const abort = new AbortController();
  let sleeps = 0;
  const p = new EventPoller({ contractIds: [FACTORY], startLedger: 100, pageSize: 2 }, {
    client, cursors: new MemoryCursorStore(), factories: [parseFactorySpec(FACTORY_SPEC)], factoryChildren: children,
    signal: abort.signal, sleep: async () => { if (++sleeps >= 3) abort.abort(); },
  });
  for await (const _ of p.stream()) { /* drain */ }
  assert.deepEqual((await children.list()).map((c) => c.contractId), [CHILD]);
  const firstRound = client.requests.findIndex((r) => r.contract === CHILD);
  assert.equal(client.requests.filter((r) => r.contract === CHILD && r.startLedger !== undefined).length, 1);
  assert.ok(firstRound > 0);
});

test('an unfiltered stream already sees every contract, so it follows nothing', async () => {
  const children = new MemoryFactoryChildStore();
  const client = fixtureClient({ '*': [{ events: [announcement], cursor: 'all-1' }] });
  const abort = new AbortController();
  let sleeps = 0;
  const p = new EventPoller({ contractIds: [], topics: [[sym('pair_created')]], startLedger: 100 }, {
    client, cursors: new MemoryCursorStore(), factories: [parseFactorySpec(FACTORY_SPEC)], factoryChildren: children,
    signal: abort.signal, sleep: async () => { if (++sleeps >= 2) abort.abort(); },
  });
  for await (const _ of p.stream()) { /* drain */ }
  assert.deepEqual(client.requests.map((r) => r.contract).filter((c) => c !== '*'), []);
  assert.deepEqual(await children.list(), []);
});

test('a factory that is not indexed is warned about, since its announcements cannot be seen', async () => {
  const logs = [];
  const other = StrKey.encodeContract(Buffer.alloc(32, 9));
  const abort = new AbortController();
  const p = new EventPoller({ contractIds: [other], startLedger: 100 }, {
    client: fixtureClient({}), cursors: new MemoryCursorStore(), factories: [parseFactorySpec(FACTORY_SPEC)],
    log: (m) => logs.push(m), signal: abort.signal, sleep: async () => abort.abort(),
  });
  for await (const _ of p.stream()) { /* drain */ }
  assert.ok(logs.some((m) => m === `factory ${FACTORY} is not among the indexed contracts, so its new contracts cannot be seen`));
});
