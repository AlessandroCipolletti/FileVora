import type { TelemetryCarrier } from '../telemetry/types.js';

export interface ProcessingJobData {
  fileId: string;
  tenantId: string;
  type: string;
  payload: Record<string, unknown>;
  schemaVersion: number;
  /**
   * @experimental OpenTelemetry trace context (ADR 0037). Top level, never part
   * of `payload`, so job descriptors and the jobs API never show it. Absent
   * when telemetry is off; workers before 1.5.0 ignore it.
   */
  telemetry?: TelemetryCarrier;
}
