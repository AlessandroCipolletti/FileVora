/**
 * Internal telemetry facade (ADR 0037). Instrumentation calls only this
 * surface. With `@opentelemetry/api` absent or `telemetry.enabled: false`
 * every method is a constant no-op; with the API present every OTel call is
 * wrapped so a throwing provider never changes an operation's result.
 */

import type { TracerProvider } from '@opentelemetry/api';
import { loadOtelApi, otelApiInfo } from './api.js';
import { isNoopMeter } from './metrics.js';
import { TELEMETRY_SCOPE, type TelemetrySpanName } from './catalog.js';
import type { ResolvedTelemetry } from './types.js';
import {
  OtelTelemetry,
  activateTelemetryHandles,
  contextKeys,
  safe,
  telemetryHandlesActive,
} from './recording.js';
import {
  NOOP_SPAN,
  NOOP_TELEMETRY,
  type AttrSource,
  type ProcessingStep,
  type Telemetry,
  type TelemetrySpan,
  type TelemetrySpanOptions,
} from './surface.js';

export type { AttrInput } from './attributes.js';
export type {
  ProcessingStep,
  Telemetry,
  TelemetryDeliveryKind,
  TelemetryLink,
  TelemetrySpan,
  TelemetrySpanContext,
  TelemetrySpanOptions,
} from './surface.js';
export { NOOP_SPAN, NOOP_TELEMETRY } from './surface.js';
export {
  isTraceparent,
  linkFromCarrier,
  metricErrorCode,
} from './recording.js';

const handles = new WeakMap<object, Telemetry>();

/** One handle per resolved config (D4). No-op when disabled or the API is absent. */
export function telemetryFor(config: {
  env: string;
  telemetry: ResolvedTelemetry;
}): Telemetry {
  const existing = handles.get(config);
  if (existing) return existing;
  const settings = config.telemetry as ResolvedTelemetry | undefined;
  const api = settings?.enabled ? loadOtelApi() : null;
  const handle =
    api && settings
      ? new OtelTelemetry(api, settings, config.env)
      : NOOP_TELEMETRY;
  if (handle !== NOOP_TELEMETRY) activateTelemetryHandles();
  handles.set(config, handle);
  return handle;
}

/** The handle carried by the active context, so deep helpers need no parameter. */
export function currentTelemetry(): Telemetry {
  if (!telemetryHandlesActive()) return NOOP_TELEMETRY;
  const api = loadOtelApi();
  if (!api) return NOOP_TELEMETRY;
  const handle = safe(() =>
    api.context.active().getValue(contextKeys(api).telemetry),
  ) as Telemetry | undefined;
  return handle ?? NOOP_TELEMETRY;
}

/**
 * `currentTelemetry().step(...)` for deep helpers (FFmpeg, Sharp, S3, Gemini,
 * webhooks). With no enabled handle in the active context it calls `fn`
 * directly: no span, no extra promise, no attribute work.
 */
export function traceStep<T>(
  step: ProcessingStep,
  name: TelemetrySpanName,
  attrs: AttrSource,
  fn: (span: TelemetrySpan) => Promise<T>,
  opts?: TelemetrySpanOptions,
): Promise<T> {
  const tel = currentTelemetry();
  return tel.active ? tel.step(step, name, attrs, fn, opts) : fn(NOOP_SPAN);
}

/** What `filevora doctor` reports about OpenTelemetry in this process. */
export interface TelemetryDescription {
  apiInstalled: boolean;
  apiVersion: string | null;
  /** A tracer provider other than the API no-op (explicit option or global delegate). */
  tracerRegistered: boolean;
  /** A meter provider other than the API no-op (explicit option or global). */
  meterRegistered: boolean;
}

/** A tracer provider that only does the API's no-op (constructor-name heuristic, D17). */
function isNoopTracerProvider(provider: unknown): boolean {
  if (!provider || typeof provider !== 'object') return true;
  const name = (provider as { constructor?: { name?: unknown } }).constructor
    ?.name;
  return typeof name === 'string' && name.startsWith('Noop');
}

/**
 * Doctor view of OpenTelemetry (ADR 0037): whether the API resolves, its
 * version, and whether real providers are registered. Explicit providers in
 * `settings` win over the globals; the global tracer provider is the API's
 * `ProxyTracerProvider`, so its delegate is inspected. Loads the API only when
 * `settings.enabled`; never registers or starts anything except asking the
 * meter provider for the `filevora` meter, as the handle would.
 */
export function describeTelemetry(
  settings: ResolvedTelemetry | undefined,
): TelemetryDescription {
  const info = otelApiInfo();
  const description: TelemetryDescription = {
    apiInstalled: info.installed,
    apiVersion: info.version,
    tracerRegistered: false,
    meterRegistered: false,
  };
  if (!info.installed || !settings?.enabled) return description;
  const api = loadOtelApi();
  if (!api) return { ...description, apiInstalled: false, apiVersion: null };
  const tracerProvider =
    settings.tracerProvider ??
    safe(() => {
      const proxy = api.trace.getTracerProvider() as TracerProvider & {
        getDelegate?: () => unknown;
      };
      return proxy.getDelegate?.() ?? proxy;
    });
  description.tracerRegistered = !isNoopTracerProvider(tracerProvider);
  const meterProvider =
    settings.meterProvider ?? safe(() => api.metrics.getMeterProvider());
  const meter = safe(() =>
    meterProvider?.getMeter(TELEMETRY_SCOPE.name, TELEMETRY_SCOPE.version),
  );
  description.meterRegistered =
    meterProvider !== undefined && !isNoopMeter(api, meterProvider, meter);
  return description;
}

/**
 * Best-effort flush of the global tracer and meter providers before a worker
 * exits (D9). Never shuts providers down. Resolves within `timeoutMs`. A
 * no-op until an enabled handle exists in this process.
 */
export async function flushTelemetry(timeoutMs = 2000): Promise<void> {
  if (!telemetryHandlesActive()) return;
  const api = loadOtelApi();
  if (!api) return;
  const targets: unknown[] = [];
  safe(() => {
    const provider = api.trace.getTracerProvider() as TracerProvider & {
      getDelegate?: () => unknown;
    };
    targets.push(provider.getDelegate?.() ?? provider);
  });
  safe(() => targets.push(api.metrics.getMeterProvider()));
  const flushes = targets.map((target) => {
    const flush = (target as { forceFlush?: () => unknown } | null)?.forceFlush;
    if (typeof flush !== 'function') return Promise.resolve();
    try {
      return Promise.resolve(flush.call(target)).catch(() => undefined);
    } catch {
      return Promise.resolve();
    }
  });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
  });
  try {
    await Promise.race([Promise.allSettled(flushes), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
