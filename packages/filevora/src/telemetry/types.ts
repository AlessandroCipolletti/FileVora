/**
 * Structural telemetry types. This module imports nothing, so the published
 * declarations never require `@opentelemetry/api` (an optional peer).
 */

/**
 * @experimental Structural subset of the `@opentelemetry/api` `TracerProvider`
 * (ADR 0037). Any real tracer provider satisfies it.
 */
export interface TelemetryTracerProvider {
  getTracer(
    name: string,
    version?: string,
    options?: { schemaUrl?: string },
  ): unknown;
}

/**
 * @experimental Structural subset of the `@opentelemetry/api` `MeterProvider`
 * (ADR 0037). Any real meter provider satisfies it.
 */
export interface TelemetryMeterProvider {
  getMeter(
    name: string,
    version?: string,
    options?: { schemaUrl?: string },
  ): unknown;
}

/** @experimental Resolved `telemetry` settings (ADR 0037). */
export interface ResolvedTelemetry {
  enabled: boolean;
  recordIds: boolean;
  recordTenant: boolean;
  metricTenantAttribute: boolean;
  segmentSpans: boolean;
  propagateWebhooks: boolean;
  setupModule?: string;
  tracerProvider?: TelemetryTracerProvider;
  meterProvider?: TelemetryMeterProvider;
}

/** Trace context carried on processing job data (top level, never in `payload`). */
export interface TelemetryCarrier {
  carrier?: Record<string, string>;
  links?: Array<Record<string, string>>;
}
