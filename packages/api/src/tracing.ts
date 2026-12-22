import type { IncomingHttpHeaders } from 'node:http';
import type { EventStore } from '@soroban-lens/store';

/*
 * Optional OpenTelemetry tracing (#456).
 *
 * Off unless the standard OTel variables ask for it. When off nothing here is
 * loaded: the server holds `undefined` instead of a tracer and takes the same
 * path it always did, and the store is not wrapped, so there is no per-request
 * or per-query cost at all.
 *
 * When on, `@opentelemetry/sdk-node` (with the OTLP exporter it bundles) is
 * imported dynamically. It is an optional peer dependency: installs that never
 * trace never download it. Spans:
 *   - one SERVER span per request, `GET /contracts/{id}/events`, continuing an
 *     incoming `traceparent`;
 *   - one INTERNAL span per store call, `store.queryEvents`, as its child.
 */

export type SpanAttributes = Record<string, string | number | boolean>;

export interface LensSpan {
  setAttribute(key: string, value: string | number | boolean): void;
  /** Rename once the route is known (the span starts before routing). */
  updateName(name: string): void;
}

export interface LensTracer {
  /**
   * Run `fn` inside a span that ends when it settles. `carrier` (request
   * headers) makes it a SERVER span continuing the caller's trace.
   */
  span<T>(name: string, attributes: SpanAttributes, fn: (span: LensSpan) => Promise<T>, carrier?: IncomingHttpHeaders): Promise<T>;
}

/** Whether the environment turns tracing on, using only standard OTel variables. */
export function tracingRequested(env: NodeJS.ProcessEnv): boolean {
  if ((env.OTEL_SDK_DISABLED ?? '').trim().toLowerCase() === 'true') return false;
  const exporters = (env.OTEL_TRACES_EXPORTER ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (exporters.length > 0) return exporters.some((e) => e !== 'none');
  return Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim());
}

/**
 * Wrap every async method of a store in a span. Synchronous members (and
 * `close`) pass straight through.
 */
export function traceStore<S extends EventStore>(store: S, tracer: LensTracer, system = 'sqlite'): S {
  const skip = new Set(['close']);
  return new Proxy(store, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string' || skip.has(prop)) {
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return (...args: unknown[]) => {
        const result = value.apply(target, args);
        if (!(result instanceof Promise)) return result;
        // The call has already started; the span times it from here, which is
        // within microseconds of the real start and keeps sync errors intact.
        return tracer.span(`store.${prop}`, { 'db.system.name': system, 'db.operation.name': prop }, () => result);
      };
    },
  });
}

/** The minimal slice of `@opentelemetry/api` used here, typed locally so the API compiles without it. */
interface OtelApi {
  trace: { getTracer(name: string, version?: string): OtelTracer };
  context: { active(): unknown };
  propagation: { extract(ctx: unknown, carrier: unknown): unknown };
  SpanKind: { SERVER: number; INTERNAL: number };
  SpanStatusCode: { ERROR: number };
}
interface OtelSpan {
  setAttribute(key: string, value: unknown): void;
  updateName(name: string): void;
  recordException(error: unknown): void;
  setStatus(status: { code: number; message?: string }): void;
  end(): void;
}
interface OtelTracer {
  startActiveSpan<T>(name: string, options: object, ctx: unknown, fn: (span: OtelSpan) => T): T;
}

export function otelTracer(api: OtelApi, version?: string): LensTracer {
  const tracer = api.trace.getTracer('@soroban-lens/api', version);
  return {
    span(name, attributes, fn, carrier) {
      const parent = carrier ? api.propagation.extract(api.context.active(), carrier) : api.context.active();
      const kind = carrier ? api.SpanKind.SERVER : api.SpanKind.INTERNAL;
      return tracer.startActiveSpan(name, { kind, attributes }, parent, async (span) => {
        try {
          return await fn(span);
        } catch (error) {
          span.recordException(error);
          span.setStatus({ code: api.SpanStatusCode.ERROR, message: error instanceof Error ? error.message : String(error) });
          throw error;
        } finally {
          span.end();
        }
      });
    },
  };
}

export interface Tracing {
  tracer: LensTracer;
  /** Flush pending spans; call on shutdown. */
  shutdown(): Promise<void>;
}

/**
 * Start the OTel SDK when the environment asks for it, else return undefined.
 * Throws with install instructions when tracing is requested but the optional
 * packages are missing, so a misconfiguration is not silently ignored.
 */
export async function startTracing(env: NodeJS.ProcessEnv = process.env, version?: string): Promise<Tracing | undefined> {
  if (!tracingRequested(env)) return undefined;
  // Traces only: the API already serves Prometheus metrics, and logs go to
  // stdout. Without these the SDK would also try to export both over OTLP.
  env.OTEL_METRICS_EXPORTER ??= 'none';
  env.OTEL_LOGS_EXPORTER ??= 'none';
  env.OTEL_SERVICE_NAME ??= 'soroban-lens-api';

  const load = (name: string): Promise<Record<string, unknown>> =>
    import(name).catch(() => {
      throw new Error(
        `OpenTelemetry tracing is configured (OTEL_* variables) but ${name} is not installed. ` +
          'Install it next to the API: npm install @opentelemetry/api @opentelemetry/sdk-node',
      );
    });
  const api = (await load('@opentelemetry/api')) as unknown as OtelApi;
  const { NodeSDK } = (await load('@opentelemetry/sdk-node')) as {
    NodeSDK: new (config?: object) => { start(): void; shutdown(): Promise<void> };
  };
  const sdk = new NodeSDK({ instrumentations: [] });
  sdk.start();
  return { tracer: otelTracer(api, version), shutdown: () => sdk.shutdown() };
}
