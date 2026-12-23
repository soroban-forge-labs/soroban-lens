#!/usr/bin/env node
/**
 * Serve the real API handlers over a Postgres store for the k6 load test.
 *
 * `packages/api/dist/bin.js` only wires the SQLite store, so bench/load.js
 * starts this small entry point for the Postgres run. It calls the same
 * createApiServer() with the same server defaults, just with a
 * PostgresEventStore instead of a SQLite one.
 */
import { parseArgs } from 'node:util';
import { PostgresEventStore } from '../../packages/store/dist/index.js';
import { createApiServer, shutdownApiServer } from '../../packages/api/dist/index.js';

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    schema: { type: 'string' },
    port: { type: 'string' },
    host: { type: 'string', default: '127.0.0.1' },
    migrate: { type: 'string', default: 'false' },
  },
});

if (!values.url || !values.schema || !values.port) {
  console.error('usage: postgres-api.js --url <postgres-url> --schema <name> --port <n>');
  process.exit(2);
}

const store = await PostgresEventStore.connect({
  connectionString: values.url,
  schema: values.schema,
  max: 8,
  migrateOnOpen: values.migrate === 'true',
});

const server = createApiServer({
  store,
  timeouts: {
    headersTimeoutMs: 15_000,
    requestTimeoutMs: 60_000,
    keepAliveTimeoutMs: 65_000,
  },
});

server.listen(Number(values.port), values.host, () => {
  console.error(`postgres-api listening on http://${values.host}:${values.port} (schema: ${values.schema})`);
});

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void shutdownApiServer(server, { timeoutMs: 5000 })
      .then(() => store.close())
      .finally(() => process.exit(0));
  });
}
