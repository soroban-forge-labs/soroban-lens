import { parentPort } from 'node:worker_threads';
import { decodeEvent, decodeScVal } from './decode.js';

export interface DecodeWorkerRequest {
  id: number;
  kind: 'event' | 'scval';
  payload: unknown;
}

export interface DecodeWorkerResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

function handleRequest(request: DecodeWorkerRequest): DecodeWorkerResponse {
  try {
    const result =
      request.kind === 'scval'
        ? decodeScVal(request.payload as never)
        : decodeEvent(request.payload as never);
    return { id: request.id, ok: true, result };
  } catch (err) {
    return {
      id: request.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

if (parentPort) {
  parentPort.on('message', (request: DecodeWorkerRequest) => {
    const response = handleRequest(request);
    parentPort!.postMessage(response);
  });
}