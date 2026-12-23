/**
 * k6 load test for the query API's main read routes.
 *
 * Normally run through `node bench/load.js`, which seeds a synthetic database,
 * starts the API and fills in the environment below. To run it by hand against
 * an already-running API:
 *
 *   BASE_URL=http://127.0.0.1:8080 HOT_CONTRACT=C... COLD_CONTRACT=C... \
 *   EVENT_ID=000... k6 run bench/k6/api-load.js
 *
 * Each route is its own constant-arrival-rate scenario: RATE requests per
 * second per route for DURATION. Per-route duration and failure metrics are
 * named route_<route>_duration / route_<route>_failed so the runner can pull
 * them out of --summary-export without parsing tagged submetrics.
 */
import http from 'k6/http';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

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

// /health and /stats are excluded by default on Postgres: /stats scans per
// contract and /health calls it twice, which dominates a short load test.
// Add them explicitly with ROUTES=... when that is what you want to measure.
const DEFAULT_ROUTES = [
  'contracts',
  'contract_events_hot',
  'contract_events_cold',
  'events_latest',
  'event_by_id',
  'contract_topics',
];

const env = __ENV;
const baseUrl = (env.BASE_URL || 'http://127.0.0.1:8080').replace(/\/$/, '');
const routes = (env.ROUTES || DEFAULT_ROUTES.join(','))
  .split(',')
  .map((route) => route.trim())
  .filter(Boolean);

const pathFor = (route) => {
  switch (route) {
    case 'health':
      return `${baseUrl}/health`;
    case 'stats':
      return `${baseUrl}/stats`;
    case 'contracts':
      return `${baseUrl}/contracts`;
    case 'contract_events_hot':
      return `${baseUrl}/contracts/${required('HOT_CONTRACT')}/events?limit=50`;
    case 'contract_events_cold':
      return `${baseUrl}/contracts/${required('COLD_CONTRACT')}/events?limit=50`;
    case 'events_latest':
      return `${baseUrl}/events?limit=50`;
    case 'event_by_id':
      return `${baseUrl}/events/${encodeURIComponent(required('EVENT_ID'))}`;
    case 'contract_topics':
      return `${baseUrl}/contracts/${required('HOT_CONTRACT')}/topics`;
    default:
      throw new Error(`unknown route "${route}"; expected one of ${ALL_ROUTES.join(', ')}`);
  }
};

function required(name) {
  const value = env[name];
  if (!value) throw new Error(`${name} is required for this route (run through bench/load.js to fill it in)`);
  return value;
}

const paths = {};
const requests = {};
const durations = {};
const failed = {};
const thresholds = {};

const rate = Number(env.RATE || 20);
const duration = env.DURATION || '15s';
const preAllocatedVUs = Number(env.PREALLOCATED_VUS || 20);
const maxVUs = Number(env.MAX_VUS || 200);
const p95Threshold = Number(env.P95_MS || 500);
const maxFailureRate = Number(env.MAX_FAILURE_RATE || 0.01);

if (!Number.isFinite(rate) || rate <= 0) throw new Error('RATE must be a positive number');

const scenarios = {};
for (const route of routes) {
  paths[route] = pathFor(route);
  requests[route] = new Counter(`route_${route}_requests`);
  durations[route] = new Trend(`route_${route}_duration`, true);
  failed[route] = new Rate(`route_${route}_failed`);
  thresholds[`route_${route}_requests`] = ['count>0'];
  thresholds[`route_${route}_duration`] = [`p(95)<${p95Threshold}`];
  thresholds[`route_${route}_failed`] = [`rate<${maxFailureRate}`];
  scenarios[route] = {
    executor: 'constant-arrival-rate',
    exec: 'load',
    rate,
    timeUnit: '1s',
    duration,
    preAllocatedVUs,
    maxVUs,
    env: { ROUTE: route },
    tags: { route },
  };
}

export const options = {
  scenarios,
  thresholds,
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
};

export function load() {
  const route = __ENV.ROUTE;
  const response = http.get(paths[route], { tags: { route } });
  requests[route].add(1);
  durations[route].add(response.timings.duration);
  const ok = check(response, {
    [`${route}: status is 200`]: (r) => r.status === 200,
  });
  failed[route].add(!ok);
}
