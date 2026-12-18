/**
 * @experimental Telemetry catalog (ADR 0037): every span, span event, metric,
 * and attribute name Filevora may emit. Instrumentation uses only these names;
 * the manifest and the docs are generated from this file.
 */

import { FILEVORA_VERSION } from '../version.js';

export { MCP_TELEMETRY_RESOURCE_KINDS } from './catalog/mcp-names.js';

/** Instrumentation scope. No schema URL in 1.5.0 (ADR 0037). */
export const TELEMETRY_SCOPE = {
  name: 'filevora',
  version: FILEVORA_VERSION,
} as const;

export {
  TELEMETRY_OPERATIONS,
  TELEMETRY_SPAN_EVENTS,
  TELEMETRY_SPANS,
  type TelemetryOperation,
  type TelemetrySpanEventName,
  type TelemetrySpanName,
} from './catalog/spans.js';
export {
  TELEMETRY_METRICS,
  type TelemetryMetricName,
} from './catalog/metrics.js';
export {
  TELEMETRY_ATTRIBUTES,
  type TelemetryAttributeKey,
} from './catalog/attributes.js';
