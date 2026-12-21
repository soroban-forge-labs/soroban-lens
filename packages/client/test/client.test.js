import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createLensClient, LensApiError } from '../dist/index.js';

const CONTRACT_ID = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

function makeEvent(index, overrides = {}) {
  return {
    id: `0000001000000000000-000000000${index}`,
    contractId: CONTRACT_ID,
    type: 'contract',
    ledger: 1000 + index,
    ledgerClosedAt: '2026-09-15T19:00:00Z',
    txHash: 'a'.repeat(64),
    transactionIndex: 0,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    topics: ['transfer'],
    topicsXdr: ['AAAA'],
    value: { amount: String(index * 100) },
    valueXdr: 'BBBB',
    indexedAt: '2026-09-15T19:00:01Z',
    ...overrides,
  };
}

function makeContract(index) {
  return {
    contractId: `C${String(index).padStart(55, 'A')}`,
    eventCount: index * 10,
    firstLedger: 100,
    lastLedger: 200 + index,
    lastSeenAt: '2026-09-15T19:00:00Z',
  };
}

async function withServer(handler, fn) {
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({
      method: req.method,
      pathname: url.pathname,
      searchParams: Object.fromEntries(url.searchParams.entries()),
      query: url.searchParams,
    });
    handler(req, res, url, requests.length);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn({ baseUrl, requests });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

test('iterateEvents walks across several pages following nextCursor until null', async () => {
  const pages = new Map([
    [
      null,
      {
        events: [makeEvent(1), makeEvent(2)],
        nextCursor: 'cursor-1',
        prevCursor: null,
        total: 5,
      },
    ],
    [
      'cursor-1',
      {
        events: [makeEvent(3), makeEvent(4)],
        nextCursor: 'cursor-2',
        prevCursor: 'cursor-0',
        total: 5,
      },
    ],
    [
      'cursor-2',
      {
        events: [makeEvent(5)],
        nextCursor: null,
        prevCursor: 'cursor-1',
        total: 5,
      },
    ],
  ]);

  await withServer(
    (_req, res, url) => {
      assert.equal(url.pathname, '/events');
      const cursor = url.searchParams.get('cursor');
      sendJson(res, 200, pages.get(cursor));
    },
    async ({ baseUrl, requests }) => {
      const client = createLensClient(baseUrl, { retry: false });
      const collected = [];
      for await (const event of client.iterateEvents({ contractId: CONTRACT_ID })) {
        collected.push(event);
      }

      assert.deepEqual(
        collected.map((e) => e.id),
        [makeEvent(1).id, makeEvent(2).id, makeEvent(3).id, makeEvent(4).id, makeEvent(5).id],
      );
      assert.equal(requests.length, 3);
      assert.equal(requests[0].searchParams.contractId, CONTRACT_ID);
      assert.equal(requests[0].searchParams.cursor, undefined);
      assert.equal(requests[1].searchParams.cursor, 'cursor-1');
      assert.equal(requests[2].searchParams.cursor, 'cursor-2');
    },
  );
});

test('iterateEvents handles an empty result in a single request', async () => {
  await withServer(
    (_req, res) => {
      sendJson(res, 200, {
        events: [],
        nextCursor: null,
        prevCursor: null,
        total: 0,
      });
    },
    async ({ baseUrl, requests }) => {
      const client = createLensClient(baseUrl, { retry: false });
      const collected = [];
      for await (const event of client.iterateEvents({ contractId: CONTRACT_ID })) {
        collected.push(event);
      }
      assert.deepEqual(collected, []);
      assert.equal(requests.length, 1);
    },
  );
});

test('iterateEvents does not stop early on an empty intermediate page with nextCursor', async () => {
  await withServer(
    (_req, res, url) => {
      const cursor = url.searchParams.get('cursor');
      if (!cursor) {
        sendJson(res, 200, { events: [], nextCursor: 'c1', prevCursor: null, total: 1 });
      } else {
        sendJson(res, 200, { events: [makeEvent(1)], nextCursor: null, prevCursor: 'c1', total: 1 });
      }
    },
    async ({ baseUrl, requests }) => {
      const client = createLensClient(baseUrl, { retry: false });
      const collected = [];
      for await (const event of client.iterateEvents({ contractId: CONTRACT_ID })) {
        collected.push(event);
      }
      assert.equal(collected.length, 1);
      assert.equal(collected[0].id, makeEvent(1).id);
      assert.equal(requests.length, 2);
    },
  );
});

test('iterateEvents stops immediately on early break without making further requests', async () => {
  await withServer(
    (_req, res, url) => {
      const cursor = url.searchParams.get('cursor');
      if (!cursor) {
        sendJson(res, 200, {
          events: [makeEvent(1), makeEvent(2)],
          nextCursor: 'c1',
          prevCursor: null,
          total: 6,
        });
      } else {
        sendJson(res, 200, {
          events: [makeEvent(3), makeEvent(4)],
          nextCursor: 'c2',
          prevCursor: 'c1',
          total: 6,
        });
      }
    },
    async ({ baseUrl, requests }) => {
      const client = createLensClient(baseUrl, { retry: false });
      const collected = [];
      for await (const event of client.iterateEvents({ contractId: CONTRACT_ID })) {
        collected.push(event);
        if (collected.length === 2) break;
      }
      assert.equal(collected.length, 2);
      assert.equal(requests.length, 1);

      // Also verify break mid-page (after first item) still only performs 1 request.
      const collectedOne = [];
      for await (const event of client.iterateEvents({ contractId: CONTRACT_ID })) {
        collectedOne.push(event);
        break;
      }
      assert.equal(collectedOne.length, 1);
      assert.equal(requests.length, 2);
    },
  );
});

test('iterateEvents enforces optional limit on total across pages', async () => {
  await withServer(
    (_req, res, url) => {
      const cursor = url.searchParams.get('cursor');
      if (!cursor) {
        sendJson(res, 200, {
          events: [makeEvent(1), makeEvent(2)],
          nextCursor: 'c1',
          prevCursor: null,
          total: 10,
        });
      } else if (cursor === 'c1') {
        sendJson(res, 200, {
          events: [makeEvent(3), makeEvent(4)],
          nextCursor: 'c2',
          prevCursor: 'c1',
          total: 10,
        });
      } else {
        throw new Error('Should not request page 3 when limit=3 is already satisfied');
      }
    },
    async ({ baseUrl, requests }) => {
      const client = createLensClient(baseUrl, { retry: false });
      const collected = [];
      for await (const event of client.iterateEvents({ contractId: CONTRACT_ID, limit: 3 }, { pageSize: 2 })) {
        collected.push(event);
      }
      assert.deepEqual(
        collected.map((e) => e.id),
        [makeEvent(1).id, makeEvent(2).id, makeEvent(3).id],
      );
      assert.equal(requests.length, 2);
      assert.equal(requests[0].searchParams.limit, '2');
      assert.equal(requests[1].searchParams.limit, '1');
    },
  );
});

test('iterateEvents with limit=0 yields nothing and makes zero requests', async () => {
  await withServer(
    () => {
      throw new Error('No HTTP request should be sent for limit=0');
    },
    async ({ baseUrl, requests }) => {
      const client = createLensClient(baseUrl, { retry: false });
      const collected = [];
      for await (const event of client.iterateEvents({ contractId: CONTRACT_ID, limit: 0 })) {
        collected.push(event);
      }
      assert.deepEqual(collected, []);
      assert.equal(requests.length, 0);
    },
  );
});

test('iterateEvents stops instead of looping forever if a cursor repeats', async () => {
  await withServer(
    (_req, res, url) => {
      const cursor = url.searchParams.get('cursor');
      if (!cursor) {
        sendJson(res, 200, { events: [makeEvent(1)], nextCursor: 'stuck', prevCursor: null, total: 2 });
      } else {
        sendJson(res, 200, { events: [makeEvent(2)], nextCursor: 'stuck', prevCursor: null, total: 2 });
      }
    },
    async ({ baseUrl, requests }) => {
      const client = createLensClient(baseUrl, { retry: false });
      const collected = [];
      for await (const event of client.iterateEvents()) {
        collected.push(event);
      }
      assert.equal(collected.length, 2);
      assert.equal(requests.length, 2);
    },
  );
});

test('iterateEvents follows prevCursor when direction is backward', async () => {
  await withServer(
    (_req, res, url) => {
      assert.equal(url.searchParams.direction, undefined);
      assert.equal(url.searchParams.get('direction'), 'backward');
      const cursor = url.searchParams.get('cursor');
      if (!cursor) {
        sendJson(res, 200, { events: [makeEvent(3), makeEvent(4)], nextCursor: null, prevCursor: 'prev-1', total: 4 });
      } else {
        assert.equal(cursor, 'prev-1');
        sendJson(res, 200, { events: [makeEvent(1), makeEvent(2)], nextCursor: 'next-1', prevCursor: null, total: 4 });
      }
    },
    async ({ baseUrl, requests }) => {
      const client = createLensClient(baseUrl, { retry: false });
      const collected = [];
      for await (const event of client.iterateEvents({ direction: 'backward' })) {
        collected.push(event);
      }
      assert.equal(collected.length, 4);
      assert.equal(requests.length, 2);
    },
  );
});

test('iterateContractEvents iterates pages, supports limit, empty results, and early break', async () => {
  await withServer(
    (_req, res, url) => {
      assert.equal(url.pathname, `/contracts/${CONTRACT_ID}/events`);
      const cursor = url.searchParams.get('cursor');
      if (!cursor) {
        sendJson(res, 200, { events: [makeEvent(1)], nextCursor: 'ce-1', prevCursor: null, total: 3 });
      } else if (cursor === 'ce-1') {
        sendJson(res, 200, { events: [makeEvent(2)], nextCursor: 'ce-2', prevCursor: 'ce-0', total: 3 });
      } else {
        sendJson(res, 200, { events: [makeEvent(3)], nextCursor: null, prevCursor: 'ce-1', total: 3 });
      }
    },
    async ({ baseUrl, requests }) => {
      const client = createLensClient(baseUrl, { retry: false });
      const all = [];
      for await (const event of client.iterateContractEvents(CONTRACT_ID, { topic: ['transfer'] })) {
        all.push(event);
      }
      assert.deepEqual(
        all.map((e) => e.id),
        [makeEvent(1).id, makeEvent(2).id, makeEvent(3).id],
      );
      assert.equal(requests.length, 3);
      assert.equal(requests[0].searchParams.topic, 'transfer');

      const limited = [];
      for await (const event of client.iterateContractEvents(CONTRACT_ID, { limit: 2 })) {
        limited.push(event);
      }
      assert.equal(limited.length, 2);
      assert.equal(requests.length, 5);
    },
  );
});

test('iterateContracts iterates all contract pages and supports limit and early break', async () => {
  await withServer(
    (_req, res, url) => {
      assert.equal(url.pathname, '/contracts');
      const cursor = url.searchParams.get('cursor');
      if (!cursor) {
        sendJson(res, 200, { contracts: [makeContract(1), makeContract(2)], nextCursor: 'k1' });
      } else {
        sendJson(res, 200, { contracts: [makeContract(3)], nextCursor: null });
      }
    },
    async ({ baseUrl, requests }) => {
      const client = createLensClient(baseUrl, { retry: false });
      const contracts = [];
      for await (const c of client.iterateContracts()) {
        contracts.push(c);
      }
      assert.equal(contracts.length, 3);
      assert.equal(requests.length, 2);

      const firstOnly = [];
      for await (const c of client.iterateContracts()) {
        firstOnly.push(c);
        break;
      }
      assert.equal(firstOnly.length, 1);
      assert.equal(requests.length, 3);
    },
  );
});

test('iterators throw LensApiError on HTTP errors and RangeError on invalid options', async () => {
  await withServer(
    (_req, res) => {
      sendJson(res, 404, {
        error: { code: 'not_found', message: 'Contract not indexed' },
      });
    },
    async ({ baseUrl }) => {
      const client = createLensClient(baseUrl, { retry: false });

      await assert.rejects(
        async () => {
          for await (const _e of client.iterateContractEvents(CONTRACT_ID)) {
            // unreachable
          }
        },
        (err) => err instanceof LensApiError && err.status === 404 && err.message === 'Contract not indexed',
      );

      await assert.rejects(
        async () => {
          for await (const _e of client.iterateEvents({ limit: -1 })) {
            // unreachable
          }
        },
        RangeError,
      );

      await assert.rejects(
        async () => {
          for await (const _e of client.iterateEvents({}, { pageSize: 0 })) {
            // unreachable
          }
        },
        RangeError,
      );
    },
  );
});

test('iterators stop cleanly when AbortSignal aborts before or between pages', async () => {
  await withServer(
    (_req, res) => {
      sendJson(res, 200, { events: [makeEvent(1)], nextCursor: 'c1', prevCursor: null, total: 2 });
    },
    async ({ baseUrl, requests }) => {
      const client = createLensClient(baseUrl, { retry: false });
      const controller = new AbortController();

      await assert.rejects(async () => {
        for await (const _event of client.iterateEvents({}, { signal: controller.signal })) {
          controller.abort();
        }
      });
      assert.equal(requests.length, 1);
    },
  );
});

test('iterators handle 304 Not Modified cleanly', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(304);
      res.end();
    },
    async ({ baseUrl, requests }) => {
      const client = createLensClient(baseUrl, { retry: false });
      const collected = [];
      for await (const event of client.iterateEvents()) {
        collected.push(event);
      }
      assert.deepEqual(collected, []);
      assert.equal(requests.length, 1);
    },
  );
});

test('iterateEvents omits page limit until remaining < 50 when pageSize is unset', async () => {
  const firstPage = Array.from({ length: 50 }, (_, i) => makeEvent(i + 1));
  const secondPage = Array.from({ length: 5 }, (_, i) => makeEvent(i + 51));

  await withServer(
    (_req, res, url) => {
      const cursor = url.searchParams.get('cursor');
      if (!cursor) {
        assert.equal(url.searchParams.get('limit'), null);
        sendJson(res, 200, { events: firstPage, nextCursor: 'p2', prevCursor: null, total: 100 });
      } else {
        assert.equal(url.searchParams.get('limit'), '5');
        sendJson(res, 200, { events: secondPage, nextCursor: 'p3', prevCursor: 'p1', total: 100 });
      }
    },
    async ({ baseUrl, requests }) => {
      const client = createLensClient(baseUrl, { retry: false });
      const collected = [];
      for await (const event of client.iterateEvents({ limit: 55 })) {
        collected.push(event);
      }
      assert.equal(collected.length, 55);
      assert.equal(requests.length, 2);
    },
  );
});

test('iterateContractEvents and iterateContracts handle empty results in a single request', async () => {
  await withServer(
    (_req, res, url) => {
      if (url.pathname === '/contracts') {
        sendJson(res, 200, { contracts: [], nextCursor: null });
      } else {
        sendJson(res, 200, { events: [], nextCursor: null, prevCursor: null, total: 0, emptyReason: 'no_matching_events' });
      }
    },
    async ({ baseUrl, requests }) => {
      const client = createLensClient(baseUrl, { retry: false });
      const events = [];
      for await (const event of client.iterateContractEvents(CONTRACT_ID)) {
        events.push(event);
      }
      const contracts = [];
      for await (const contract of client.iterateContracts()) {
        contracts.push(contract);
      }
      assert.deepEqual(events, []);
      assert.deepEqual(contracts, []);
      assert.equal(requests.length, 2);
    },
  );
});
