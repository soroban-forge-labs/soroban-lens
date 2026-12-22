import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebSocket } from 'ws';
import type { EventQuery, EventStore, LensEvent, Logger } from '@soroban-lens/store';
import { ApiError } from './errors.js';

export interface EventStreamOptions {
  /** How often to look for newly indexed events. @default 1000 */
  pollIntervalMs?: number;
  /** How often to send an SSE comment so proxies keep an idle connection open. @default 15000 */
  heartbeatMs?: number;
  /** Open streams beyond this are refused with 503. @default 1000 */
  maxStreams?: number;
  /** Open streams per client (IP or API key) beyond this are refused with 429. @default 5 */
  maxStreamsPerClient?: number;
  /** Events written per query while catching a stream up. @default 100 */
  batchSize?: number;
  /**
   * Maximum missed events replayed on a `Last-Event-ID` reconnect before the
   * server tells the client to refetch instead. @default 1000
   */
  maxReplayEvents?: number;
}

/**
 * Turns one event into the SSE frame written for it. The plain stream writes
 * `id:` + `data: <event JSON>`; a GraphQL subscription writes a `next` frame
 * carrying the selected fields instead (#443).
 */
export type StreamFrameFormatter = (event: LensEvent) => string | Promise<string>;

/** How a subscriber's frames are written: the default JSON events, or a custom format. */
export interface SubscribeFormat {
  frame: StreamFrameFormatter;
  /** Written once when the server ends the stream (shutdown), e.g. a GraphQL `complete`. */
  closing?: string;
}

/** The default frame: the event id, so `Last-Event-ID` resumes, and the event JSON. */
const jsonFrame: StreamFrameFormatter = (event) => `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;

interface Subscriber {
  /** Deliver one annotated event to this transport. */
  send(event: LensEvent): Promise<void>;
  /** Close the underlying transport. */
  close(): void;
  /** Present for SSE subscribers, so the hub can send idle keep-alive comments. */
  res?: ServerResponse;
  query: EventQuery;
  format: SubscribeFormat;
  /** The last event id this stream has passed, or ''. Everything after it is still owed. */
  lastId: string;
  draining: boolean;
  key: string;
}

/**
 * Fans newly indexed events out to streams (SSE, WebSocket, …).
 *
 * The indexer is a separate process writing to the same database, so there is
 * nothing to subscribe to; instead one shared timer asks the store for its
 * newest id and only queries on behalf of streams that are behind it. Per
 * stream the state is a single id: nothing is buffered, and a client that
 * cannot keep up is skipped until its socket drains, so memory stays flat no
 * matter how many streams are open or how slow they are.
 *
 * Subscribers are transport-agnostic: they implement `send(event)`, so SSE
 * and WebSocket clients share the same poll-and-drain broadcast loop.
 */
export class EventStreamHub {
  readonly #store: EventStore;
  readonly #annotate: (events: LensEvent[]) => Promise<LensEvent[]>;
  readonly #log: Logger;
  readonly #pollIntervalMs: number;
  readonly #heartbeatMs: number;
  readonly #maxStreams: number;
  readonly #maxStreamsPerClient: number;
  readonly #batchSize: number;
  readonly #maxReplayEvents: number;
  readonly #subscribers = new Set<Subscriber>();
  readonly #counts = new Map<string, number>();
  #pollTimer: NodeJS.Timeout | undefined;
  #heartbeatTimer: NodeJS.Timeout | undefined;
  #polling = false;

  constructor(
    store: EventStore,
    annotate: (events: LensEvent[]) => Promise<LensEvent[]>,
    log: Logger,
    options: EventStreamOptions = {},
  ) {
    this.#store = store;
    this.#annotate = annotate;
    this.#log = log;
    this.#pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.#heartbeatMs = options.heartbeatMs ?? 15_000;
    this.#maxStreams = options.maxStreams ?? 1000;
    this.#maxStreamsPerClient = options.maxStreamsPerClient ?? 5;
    this.#batchSize = options.batchSize ?? 100;
    this.#maxReplayEvents = options.maxReplayEvents ?? 1000;
  }

  get size(): number {
    return this.#subscribers.size;
  }

  /**
   * Open an SSE stream. `after` is the `Last-Event-ID` to resume from; without one the
   * stream starts at the present and carries only events indexed from now on.
   */
  async subscribe(
    req: IncomingMessage,
    res: ServerResponse,
    query: EventQuery,
    after: string | undefined,
    format: SubscribeFormat = { frame: jsonFrame },
    clientKey = 'unknown',
  ): Promise<void> {
    if (this.#subscribers.size >= this.#maxStreams) {
      throw ApiError.unavailable(`At most ${this.#maxStreams} event streams may be open at once.`, 5);
    }
    const current = this.#counts.get(clientKey) ?? 0;
    if (current >= this.#maxStreamsPerClient) {
      throw ApiError.tooManyRequests(`At most ${this.#maxStreamsPerClient} concurrent event streams are allowed per client.`, 5);
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      // Tells nginx-style proxies not to buffer, which would hold events back.
      'X-Accel-Buffering': 'no',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    // `retry` is how long a browser's EventSource waits before reconnecting.
    res.write('retry: 3000\n\n');

    let lastId = (await this.#store.getLatestEventId()) ?? '';
    if (after) {
      const missed = await this.#countMissed(query, after);
      if (missed > this.#maxReplayEvents) {
        res.write(
          `event: resync\ndata: ${JSON.stringify({
            code: 'resync_required',
            message: `Missed ${missed} events, which exceeds the replay limit of ${this.#maxReplayEvents}. Refetch from GET /events.`,
            missed,
            limit: this.#maxReplayEvents,
          })}\n\n`,
        );
        res.end();
        return;
      }
      lastId = after;
    }

    const subscriber: Subscriber = {
      send: async (event: LensEvent) => {
        res.write(await format.frame(event));
      },
      close: () => {
        if (format.closing && !res.writableEnded) res.write(format.closing);
        res.end();
      },
      res,
      query,
      format,
      lastId,
      draining: false,
      key: clientKey,
    };
    this.#subscribers.add(subscriber);
    this.#counts.set(clientKey, current + 1);
    this.#start();
    res.on('close', () => {
      this.#subscribers.delete(subscriber);
      const n = (this.#counts.get(clientKey) ?? 1) - 1;
      if (n <= 0) this.#counts.delete(clientKey); else this.#counts.set(clientKey, n);
      if (this.#subscribers.size === 0) this.#stop();
    });

    // A resuming client is owed events right away, not one poll interval from now.
    const latest = await this.#store.getLatestEventId();
    if (latest !== null) void this.#drain(subscriber, latest);
  }

  /** Open a WebSocket stream (#433). It starts at the present, like an SSE stream without `Last-Event-ID`. */
  subscribeWs(ws: WebSocket, query: EventQuery, clientKey = 'unknown'): void {
    if (this.#subscribers.size >= this.#maxStreams) {
      ws.close(1013, `At most ${this.#maxStreams} event streams may be open at once.`);
      return;
    }
    const current = this.#counts.get(clientKey) ?? 0;
    if (current >= this.#maxStreamsPerClient) {
      ws.close(1013, `At most ${this.#maxStreamsPerClient} concurrent event streams are allowed per client.`);
      return;
    }

    const subscriber: Subscriber = {
      send: async (event: LensEvent) => {
        ws.send(JSON.stringify(event));
      },
      close: () => {
        ws.close();
      },
      query,
      format: { frame: jsonFrame },
      lastId: '',
      draining: false,
      key: clientKey,
    };
    this.#subscribers.add(subscriber);
    this.#counts.set(clientKey, current + 1);
    this.#start();
    ws.on('close', () => {
      this.#subscribers.delete(subscriber);
      const n = (this.#counts.get(clientKey) ?? 1) - 1;
      if (n <= 0) this.#counts.delete(clientKey); else this.#counts.set(clientKey, n);
      if (this.#subscribers.size === 0) this.#stop();
    });

    // WebSocket upgrade is synchronous; backfill from the present on the next tick.
    void this.#store.getLatestEventId().then((latest) => {
      if (latest !== null) {
        subscriber.lastId = latest;
      }
    });
  }

  /** End every open stream. Called on shutdown, as an open stream would otherwise hold `server.close()` forever. */
  closeAll(): void {
    for (const subscriber of this.#subscribers) subscriber.close();
    this.#subscribers.clear();
    this.#stop();
  }

  #start(): void {
    if (this.#pollTimer) return;
    this.#pollTimer = setInterval(() => void this.#poll(), this.#pollIntervalMs);
    this.#heartbeatTimer = setInterval(() => {
      for (const subscriber of [...this.#subscribers]) {
        // SSE heartbeat: only SSE subscribers have a `res`; WebSocket sends
        // its own ping/pong.
        if (subscriber.res && !subscriber.res.writableNeedDrain) subscriber.res.write(': keep-alive\n\n');
      }
    }, this.#heartbeatMs);
    this.#pollTimer.unref();
    this.#heartbeatTimer.unref();
  }

  #stop(): void {
    if (this.#pollTimer) clearInterval(this.#pollTimer);
    if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
    this.#pollTimer = undefined;
    this.#heartbeatTimer = undefined;
  }

  async #poll(): Promise<void> {
    if (this.#polling) return;
    this.#polling = true;
    try {
      const latest = await this.#store.getLatestEventId();
      if (latest === null) return;
      for (const subscriber of [...this.#subscribers]) {
        if (latest > subscriber.lastId) await this.#drain(subscriber, latest);
      }
    } catch (error) {
      this.#log.warn('stream_poll_failed', `event stream poll failed: ${error instanceof Error ? error.message : error}`);
    } finally {
      this.#polling = false;
    }
  }

  /**
   * Count matching events after `after` up to the replay limit plus one.
   * Used only on reconnect to decide whether a gap can be replayed safely.
   */
  async #countMissed(query: EventQuery, after: string): Promise<number> {
    const cap = this.#maxReplayEvents + 1;
    let missed = 0;
    let cursor = after;
    while (missed < cap) {
      const page = await this.#store.queryEvents({
        ...query,
        order: 'asc',
        direction: 'forward',
        limit: Math.min(this.#batchSize, cap - missed),
        skipTotal: true,
        cursor,
      });
      missed += page.events.length;
      if (!page.nextCursor || page.events.length === 0) return missed;
      cursor = page.nextCursor;
    }
    return missed;
  }

  /**
   * Write every event after the subscriber's position that matches its filter.
   *
   * `latest` was read before the query ran, so once a query comes back with
   * nothing more, everything up to `latest` has been checked and the position
   * can jump there. That is what stops a stream whose filter matches nothing
   * from re-querying the same range on every poll.
   */
  async #drain(subscriber: Subscriber, latest: string): Promise<void> {
    if (subscriber.draining) return;
    subscriber.draining = true;
    try {
      for (;;) {
        const page = await this.#store.queryEvents({
          ...subscriber.query,
          order: 'asc',
          direction: 'forward',
          limit: this.#batchSize,
          skipTotal: true,
          ...(subscriber.lastId ? { cursor: subscriber.lastId } : {}),
        });

        const annotated = await this.#annotate(page.events);
        for (const [i, event] of annotated.entries()) {
          await subscriber.send(event);
          subscriber.lastId = page.events[i]?.id ?? event.id;
        }

        if (!page.nextCursor) {
          if (latest > subscriber.lastId) subscriber.lastId = latest;
          return;
        }
      }
    } catch (error) {
      this.#log.warn('stream_drain_failed', `event stream drain failed: ${error instanceof Error ? error.message : error}`);
    } finally {
      subscriber.draining = false;
    }
  }
}
