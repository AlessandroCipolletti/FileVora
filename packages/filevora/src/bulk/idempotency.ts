import { createHash } from 'node:crypto';
import type { BulkInput } from '../types/index.js';

export const BULK_BODY_HASH_KEY = '_bodyHash';

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableJson(entry)).join(',')}]`;
  }
  const object = value as Record<string, unknown>;
  const keys = Object.keys(object).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`)
    .join(',')}}`;
}

/** Canonical request body for bulk idempotency (tenant + principal + input). */
export function bulkRequestBodyHash(
  input: BulkInput,
  principalId: string,
): string {
  const canonical = {
    operation: input.operation,
    mode: input.mode ?? 'auto',
    fileIds: input.fileIds,
    filter: input.filter,
    expectedCount: input.expectedCount,
    allowAll: input.allowAll,
    atomic: input.atomic,
    confirm: input.confirm,
    params: input.params,
    principalId,
  };
  return createHash('sha256').update(stableJson(canonical)).digest('hex');
}

export function readBulkBodyHash(paramsJson: string): string | null {
  try {
    const parsed = JSON.parse(paramsJson) as Record<string, unknown>;
    const raw = parsed[BULK_BODY_HASH_KEY];
    return typeof raw === 'string' && raw ? raw : null;
  } catch {
    return null;
  }
}
