import type { ResolvedConfig } from '../config/load.js';
import type { Telemetry } from './index.js';

export type DedupTelemetryOutcome =
  'shared' | 'returned-existing' | 'stored' | 'instant';

/** Records dedup counters and sets the operation-span outcome (ADR 0037). */
export function recordDedupHit(
  tel: Telemetry,
  config: ResolvedConfig,
  outcome: DedupTelemetryOutcome,
  savedBytes: number,
  tenantId?: string,
): void {
  if (!tel.metering || savedBytes <= 0) return;
  const attrs = {
    'filevora.dedup.mode': config.dedup.mode,
    'filevora.dedup.scope': config.dedup.scope,
    'filevora.dedup.outcome': outcome,
    'filevora.tenant.id': tenantId,
  };
  tel.count('filevora.dedup.hits', 1, attrs);
  tel.count('filevora.dedup.saved_bytes', savedBytes, attrs);
  tel.setAttributes({ 'filevora.dedup.outcome': outcome });
}
