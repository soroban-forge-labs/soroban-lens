import { parentPort } from 'node:worker_threads';
import { decodeEvent } from './decode.js';

type RawEventInput = Parameters<typeof decodeEvent>[0];

/**
 * Decode worker for PooledSqliteEventStore (#147).
 *
 * Protocol (must match pooled-store.ts): announce `{ kind: 'ready' }` once
 * loaded; for each `{ seq, payload }` request, where `payload` is a raw event
 * as JSON, reply `{ kind: 'result', seq, value }` or
 * `{ kind: 'error', seq, error }`.
 */
export interface DecodeWorkerRequest {
  seq: number;
  payload: string;
}

if (parentPort) {
  const port = parentPort;
  port.on('message', (request: DecodeWorkerRequest) => {
    try {
      const raw = JSON.parse(request.payload) as RawEventInput;
      port.postMessage({ kind: 'result', seq: request.seq, value: decodeEvent(raw) });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      port.postMessage({
        kind: 'error',
        seq: request.seq,
        error: { name: error.name, message: error.message, stack: error.stack },
      });
    }
  });
  port.postMessage({ kind: 'ready' });
}
