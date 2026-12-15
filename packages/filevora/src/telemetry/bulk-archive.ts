import type { BulkOperation, BulkResult } from '../types/index.js';
import type { Telemetry } from './index.js';

function bulkMetricAttrs(input: {
  operation: BulkOperation;
  mode: BulkResult['mode'];
  outcome: string;
  tenantId?: string;
}): Record<string, string | undefined> {
  return {
    'filevora.bulk.operation': input.operation,
    'filevora.bulk.mode': input.mode,
    'filevora.outcome': input.outcome,
    'filevora.tenant.id': input.tenantId,
  };
}

export function recordBulkRunMetrics(
  tel: Telemetry,
  input: {
    operation: BulkOperation;
    mode: BulkResult['mode'];
    outcome: string;
    items: number;
    durationSeconds: number;
    tenantId?: string;
  },
): void {
  if (!tel.metering || input.items <= 0) return;
  const attrs = bulkMetricAttrs(input);
  tel.count('filevora.bulk.items', input.items, attrs);
  if (input.durationSeconds > 0) {
    tel.record('filevora.bulk.duration', input.durationSeconds, attrs);
  }
}

export function recordArchiveStreamMetrics(
  tel: Telemetry,
  input: {
    fileCount: number;
    bytes: number;
    durationSeconds: number;
    outcome: string;
    tenantId?: string;
  },
): void {
  if (!tel.metering) return;
  const attrs = {
    'filevora.outcome': input.outcome,
    'filevora.tenant.id': input.tenantId,
  };
  if (input.fileCount > 0) {
    tel.count('filevora.archive.count', input.fileCount, attrs);
  }
  if (input.bytes > 0) {
    tel.count('filevora.archive.bytes', input.bytes, attrs);
  }
  if (input.durationSeconds > 0) {
    tel.record('filevora.archive.duration', input.durationSeconds, attrs);
  }
}
