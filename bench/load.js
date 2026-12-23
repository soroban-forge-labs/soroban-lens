#!/usr/bin/env node
/**
 * #464: k6 load test of the API's main read routes against a synthetic database.
 *
 *   npm run bench:load -- --backend sqlite
 *   npm run bench:load -- --backend postgres --postgres-url postgres://lens:lens@localhost:5432/lens
 *   npm run bench:load -- --backend both --postgres-url ... --events 20000 --rate 20 --duration 15s
 *
 * Seeds a fresh database per backend with the deterministic dataset from
 * bench/lib/dataset.js, starts the API (the real bin for SQLite; the same
 * createApiServer handlers over PostgresEventStore for Postgres), runs
 * bench/k6/api-load.js, and writes a JSON + Markdown report. The k6 binary is
 * `--k6` / $K6 / `k6` on PATH. `pg` must be installed for a Postgres run
 * (`npm install --no-save pg@8`, as docker-compose.postgres.yml does).
 */
import { readFileSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus, tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { createDataset } from './lib/dataset.js';
import { startApi } from './lib/api.js';

const ALL_ROUTES = [
  'health',
  'stats',
  'contracts',
  'contract_events_hot',
  'contract_events_cold',
  'events_latest',
  'event_by_id',
  'contract_topics',
];
// /health and /stats are opt-in via --routes: they are probe/diagnostic
// endpoints, and on Postgres their aggregate scans dominate a short test.
const DEFAULT_ROUTES = [
  'contracts',
  'contract_events_hot',
  'contract_events_cold',
  'events_latest',
  'event_by_id',
  'contract_topics',
];

const { values } = parseArgs({
  options: {
    root: { type: 'string', default: '.' },
    backend: { type: 'string', default: process.env.LENS_BENCH_BACKEND ?? 'sqlite' },
    'postgres-url': { type: 'string', default: process.env.LENS_BENCH_POSTGRES_URL ?? process.env.LENS_TEST_POSTGRES_URL },
    events: { type: 'string', default: '20000' },
    seed: { type: 'string', default: '1' },
    rate: { type: 'string', default: '20' },
    duration: { type: 'string', default: '15s' },
    'p95-ms': { type: 'string', default: '500' },
    'max-failure-rate': { type: 'string', default: '0.01' },
    routes: { type: 'string', default: DEFAULT_ROUTES.join(',') },
    k6: { type: 'string', default: process.env.K6 ?? 'k6' },
    out: { type: 'string', default: 'bench/results/load-latest.json' },
    md: { type: 'string', default: 'bench/results/load-latest.md' },
  },
});

const root = resolve(values.root);
const events = Number(values.events);
const seed = Number(values.seed);
const rate = Number(values.rate);
const routes = values.routes.split(',').map((route) => route.trim()).filter(Boolean);
const backends = values.backend === 'both' ? ['sqlite', 'postgres'] : [values.backend];
const postgresUrl = values['postgres-url'];
const BATCH_SIZE = 5000;

if (!['sqlite', 'postgres', 'both'].includes(values.backend)) {
  throw new Error('--backend must be sqlite, postgres or both');
}
if (!Number.isInteger(events) || events < 1000) throw new Error('--events must be an integer >= 1000');
if (!Number.isInteger(seed)) throw new Error('--seed must be an integer');
if (!Number.isFinite(rate) || rate <= 0) throw new Error('--rate must be a positive number');
if (routes.length === 0) throw new Error('--routes must name at least one route');
for (const route of routes) {
  if (!ALL_ROUTES.includes(route)) throw new Error(`unknown route "${route}"; expected one of ${ALL_ROUTES.join(', ')}`);
}
if (backends.includes('postgres') && !postgresUrl) {
  throw new Error('Postgres runs need --postgres-url or LENS_BENCH_POSTGRES_URL / LENS_TEST_POSTGRES_URL');
}

const round = (n, digits = 2) => (n === undefined || Number.isNaN(n) ? null : Math.round(n * 10 ** digits) / 10 ** digits);
const errorText = (error) => (error instanceof Error ? error.message : String(error));

async function loadStoreModule() {
  const entry = join(root, 'packages/store/dist/index.js');
  try {
    await access(entry);
  } catch {
    throw new Error(`${entry} does not exist. Build first: (cd ${root} && npm run build -w @soroban-lens/store -w @soroban-lens/api)`);
  }
  return import(pathToFileURL(entry).href);
}

async function seedSqlite(dataset) {
  const { SqliteEventStore } = await loadStoreModule();
  const dir = await mkdtemp(join(tmpdir(), 'lens-load-'));
  const dbPath = join(dir, 'lens.db');
  const store = new SqliteEventStore({ path: dbPath, checkpointIntervalMs: 0 });
  try {
    for (const batch of dataset.batches(BATCH_SIZE)) await store.insertEvents(batch);
    await store.checkpoint('TRUNCATE');
    const stats = await store.getStats();
    if (stats.eventCount !== events) {
      throw new Error(`expected ${events} events after seeding, store reports ${stats.eventCount}`);
    }
    const contracts = (await store.listContracts(1000)).sort((a, b) => a.eventCount - b.eventCount);
    if (contracts.length < 2) throw new Error(`expected at least two contracts, got ${contracts.length}`);
    await store.close();
    return {
      dbPath,
      hotContract: contracts.at(-1).contractId,
      coldContract: contracts[0].contractId,
      eventId: dataset.info.midId,
      async cleanup() {
        await rm(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await store.close().catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function seedPostgres(dataset, url) {
  const { PostgresEventStore } = await loadStoreModule();
  const pg = await import('pg').catch(() => {
    throw new Error('Postgres runs need the optional pg package: npm install --no-save pg@8');
  });
  const Pool = pg.Pool ?? pg.default.Pool;
  const schema = `lens_load_${Date.now()}_${process.pid}`;
  const poolOptions = { connectionString: url, max: 1, options: `-c search_path="${schema}",public` };
  const dropSchema = async () => {
    const pool = new Pool({ connectionString: url, max: 1 });
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  };

  const loader = await PostgresEventStore.connect({ connectionString: url, schema, max: 4 });
  try {
    for (const batch of dataset.batches(BATCH_SIZE)) await loader.insertEvents(batch);
    await loader.close();

    const pool = new Pool(poolOptions);
    try {
      // Same as query-plans.js: set the visibility map autovacuum would have.
      await pool.query('VACUUM ANALYZE');
      const { rows: counts } = await pool.query('SELECT COUNT(*)::int AS n FROM events');
      if (counts[0].n !== events) {
        throw new Error(`expected ${events} events after seeding, Postgres reports ${counts[0].n}`);
      }
      const { rows } = await pool.query(
        'SELECT contract_id, COUNT(*)::int AS n FROM events GROUP BY contract_id ORDER BY n ASC',
      );
      if (rows.length < 2) throw new Error(`expected at least two contracts, got ${rows.length}`);
      return {
        schema,
        hotContract: rows.at(-1).contract_id,
        coldContract: rows[0].contract_id,
        eventId: dataset.info.midId,
        async cleanup() {
          await dropSchema();
        },
      };
    } finally {
      await pool.end();
    }
  } catch (error) {
    await loader.close().catch(() => {});
    await dropSchema().catch(() => {});
    throw error;
  }
}

function k6Version(k6) {
  const result = spawnSync(k6, ['version'], { encoding: 'utf8' });
  if (result.error) throw new Error(`could not run k6 (${k6}): ${result.error.message}. Install k6 or pass --k6 <path>.`);
  return (result.stdout || result.stderr || '').trim().replace(/^k6\s+/, '');
}

function runK6({ k6, baseUrl, db, workDir }) {
  const summaryPath = join(workDir, 'k6-summary.json');
  const k6Env = {
    BASE_URL: baseUrl,
    HOT_CONTRACT: db.hotContract,
    COLD_CONTRACT: db.coldContract,
    EVENT_ID: db.eventId,
    RATE: String(rate),
    DURATION: values.duration,
    P95_MS: values['p95-ms'],
    MAX_FAILURE_RATE: values['max-failure-rate'],
    ROUTES: routes.join(','),
  };
  const envArgs = Object.entries(k6Env).flatMap(([key, value]) => ['--env', `${key}=${value}`]);
  // Async spawn (not spawnSync): the parent event loop must stay free to drain
  // the API child's stdout/stderr while k6 runs, or a chatty API fills the pipe
  // buffer and blocks mid-test.
  return new Promise((resolve, reject) => {
    const child = spawn(
      k6,
      ['run', '--no-color', ...envArgs, '--summary-export', summaryPath, join(root, 'bench/k6/api-load.js')],
      { cwd: root, env: { ...process.env, ...k6Env }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    const keep = (current, chunk) => (current + chunk).slice(-100_000);
    child.stdout.on('data', (chunk) => { stdout = keep(stdout, chunk); });
    child.stderr.on('data', (chunk) => { stderr = keep(stderr, chunk); });
    child.on('error', (error) => reject(new Error(`could not run k6: ${error.message}`)));
    child.on('close', (code) => {
      if (code !== 0) {
        const tail = (text) => (text || '').slice(-6000);
        reject(new Error(`k6 exited with status ${code}\n--- stdout ---\n${tail(stdout)}\n--- stderr ---\n${tail(stderr)}`));
        return;
      }
      try {
        resolve(JSON.parse(readFileSync(summaryPath, 'utf8')));
      } catch (error) {
        reject(error);
      }
    });
  });
}

function parseSummary(summary) {
  // --summary-export flattens each metric to its values:
  // counters {count, rate}, trends {avg, med, p(95), ...}, rates {value, passes, fails}.
  const metrics = summary.metrics ?? {};
  const metric = (name) => metrics[name] ?? {};
  const perRoute = {};
  for (const route of routes) {
    const requests = metric(`route_${route}_requests`);
    const duration = metric(`route_${route}_duration`);
    const failed = metric(`route_${route}_failed`);
    if (!requests.count) {
      const keys = Object.keys(metrics).filter((key) => key.startsWith('route_'));
      throw new Error(`k6 summary has no samples for route ${route} (route metrics: ${keys.join(', ') || 'none'})`);
    }
    perRoute[route] = {
      requests: requests.count,
      rps: round(requests.rate),
      p50Ms: round(duration.med),
      p95Ms: round(duration['p(95)']),
      p99Ms: round(duration['p(99)']),
      avgMs: round(duration.avg),
      maxMs: round(duration.max),
      failedRate: round(failed.value, 4),
    };
  }
  const http = metric('http_reqs');
  const overall = metric('http_req_duration');
  const failures = metric('http_req_failed');
  const dropped = metric('dropped_iterations');
  return {
    routes: perRoute,
    total: {
      requests: http.count ?? 0,
      rps: round(http.rate),
      p50Ms: round(overall.med),
      p95Ms: round(overall['p(95)']),
      p99Ms: round(overall['p(99)']),
      failedRate: round(failures.value, 4),
      droppedIterations: dropped.count ?? 0,
    },
  };
}

function markdown(result) {
  const { meta, backends: results } = result;
  const lines = [
    '## k6 API load test (#464)',
    '',
    `${meta.events.toLocaleString('en-US')} events, seed ${meta.seed}, ${meta.ratePerRoute} requests/s per route for ${meta.duration} across ${meta.routes.length} routes. k6 ${meta.k6}, Node ${meta.node}, ${meta.cpu} x${meta.cpuCount}, ${meta.platform}.`,
    '',
  ];
  for (const [backend, data] of Object.entries(results)) {
    lines.push(`### ${backend === 'postgres' ? 'Postgres' : 'SQLite'}`, '');
    lines.push('| Route | Requests/s | p50 (ms) | p95 (ms) | p99 (ms) | Failed |', '|---|---:|---:|---:|---:|---:|');
    for (const [route, row] of Object.entries(data.routes)) {
      lines.push(
        `| \`${route}\` | ${row.rps.toFixed(1)} | ${row.p50Ms.toFixed(2)} | ${row.p95Ms.toFixed(2)} | ${row.p99Ms.toFixed(2)} | ${(row.failedRate * 100).toFixed(2)}% |`,
      );
    }
    lines.push(
      `| **All routes** | ${data.total.rps.toFixed(1)} | ${data.total.p50Ms.toFixed(2)} | ${data.total.p95Ms.toFixed(2)} | ${data.total.p99Ms.toFixed(2)} | ${(data.total.failedRate * 100).toFixed(2)}% |`,
      '',
    );
    lines.push(
      `Requests: ${data.total.requests.toLocaleString('en-US')}; dropped iterations: ${data.total.droppedIterations}.`,
      '',
    );
  }
  return `${lines.join('\n')}\n`;
}

async function runBackend(backend, dataset, k6) {
  const workDir = await mkdtemp(join(tmpdir(), 'lens-load-run-'));
  const db = backend === 'sqlite' ? await seedSqlite(dataset) : await seedPostgres(dataset, postgresUrl);
  let api;
  try {
    api = await startApi({
      root,
      dbPath: db.dbPath,
      startTimeoutMs: 120_000,
      ...(backend === 'postgres' ? { postgres: { url: postgresUrl, schema: db.schema } } : {}),
    });
    return parseSummary(await runK6({ k6, baseUrl: api.baseUrl, db, workDir }));
  } catch (error) {
    const apiOutput = api?.output();
    throw new Error(`${backend}: ${errorText(error)}${apiOutput ? `\n--- API output (tail) ---\n${apiOutput}` : ''}`);
  } finally {
    if (api) await api.stop().catch(() => {});
    await db.cleanup().catch(() => {});
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const k6 = values.k6;
  const version = k6Version(k6);
  const dataset = createDataset({ events, seed });
  const results = {};

  for (const backend of backends) {
    console.error(`Seeding ${events.toLocaleString('en-US')} synthetic events into ${backend}...`);
    const started = performance.now();
    results[backend] = await runBackend(backend, dataset, k6);
    console.error(`  ${backend} load test finished in ${((performance.now() - started) / 1000).toFixed(1)}s`);
  }

  let commit = null;
  try {
    commit = execFileSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    // not a git checkout
  }

  const result = {
    schema: 1,
    meta: {
      events,
      seed,
      ratePerRoute: rate,
      duration: values.duration,
      p95ThresholdMs: Number(values['p95-ms']),
      maxFailureRate: Number(values['max-failure-rate']),
      routes,
      k6: version,
      commit,
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      cpu: cpus()[0]?.model ?? 'unknown',
      cpuCount: cpus().length,
      memoryGb: Math.round(totalmem() / 1024 ** 3),
      timestamp: new Date().toISOString(),
    },
    backends: results,
  };

  const outPath = resolve(values.out);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`);

  const report = markdown(result);
  if (values.md) {
    const mdPath = resolve(values.md);
    await mkdir(dirname(mdPath), { recursive: true });
    await writeFile(mdPath, report);
  }
  console.log(`\n${report}\nWrote ${outPath}${values.md ? ` and ${resolve(values.md)}` : ''}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
