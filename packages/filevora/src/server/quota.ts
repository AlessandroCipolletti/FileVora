import { createHash } from 'node:crypto';
import { fail, isFileSdkError } from '../errors/error.js';
import type { Sql } from '../metadata/sqlite.js';
import type { UploadPolicy } from '../types/index.js';
import { NOT_TOMBSTONE_PREDICATE } from './live-file.js';
import { trackMysqlQuotaLock } from '../metadata/quota-lock.js';

/** Where the effective tenant (or owner) limit came from. */
export type QuotaSource = 'policy' | 'config' | 'none';

export interface ResolvedQuota {
  /** `null` means unlimited. */
  tenantLimitBytes: number | null;
  tenantSource: QuotaSource;
  /** `null` means no owner cap (or unlimited when `ownerSource === 'policy'`). */
  ownerLimitBytes: number | null;
  ownerSource: QuotaSource;
}

/**
 * Resolve tenant/owner limits: policy wins, then config, else unlimited.
 * `policy.tenantQuotaBytes === null` → unlimited (ignores config).
 * `policy.tenantQuotaBytes === undefined` → `defaults.tenantQuotaBytes`.
 * `policy.ownerQuotaBytes === undefined` → no owner cap.
 * `policy.ownerQuotaBytes === null` → unlimited for that owner.
 */
export function resolveQuota(
  policy: UploadPolicy | undefined,
  configTenantQuotaBytes: number | undefined,
): ResolvedQuota {
  let tenantLimitBytes: number | null = null;
  let tenantSource: QuotaSource = 'none';
  if (policy?.tenantQuotaBytes === null) {
    tenantLimitBytes = null;
    tenantSource = 'policy';
  } else if (
    typeof policy?.tenantQuotaBytes === 'number' &&
    Number.isFinite(policy.tenantQuotaBytes)
  ) {
    tenantLimitBytes = policy.tenantQuotaBytes;
    tenantSource = 'policy';
  } else if (
    typeof configTenantQuotaBytes === 'number' &&
    Number.isFinite(configTenantQuotaBytes)
  ) {
    tenantLimitBytes = configTenantQuotaBytes;
    tenantSource = 'config';
  }

  let ownerLimitBytes: number | null = null;
  let ownerSource: QuotaSource = 'none';
  if (policy?.ownerQuotaBytes === null) {
    ownerLimitBytes = null;
    ownerSource = 'policy';
  } else if (
    typeof policy?.ownerQuotaBytes === 'number' &&
    Number.isFinite(policy.ownerQuotaBytes)
  ) {
    ownerLimitBytes = policy.ownerQuotaBytes;
    ownerSource = 'policy';
  }

  return {
    tenantLimitBytes,
    tenantSource,
    ownerLimitBytes,
    ownerSource,
  };
}

/**
 * `filevora.quota.source` of a `QUOTA_EXCEEDED` error (the limit that
 * rejected it), or `undefined` for any other error. Telemetry only; the error
 * itself is never changed.
 */
export function quotaRejectionSource(
  error: unknown,
  resolved: ResolvedQuota,
): 'policy' | 'config' | undefined {
  if (!isFileSdkError(error) || error.code !== 'QUOTA_EXCEEDED') {
    return undefined;
  }
  const source =
    error.context?.scope === 'owner'
      ? resolved.ownerSource
      : resolved.tenantSource;
  return source === 'none' ? undefined : source;
}

/** Snapshot of resolved limits for async jobs (worker has no RequestContext). */
export function quotaJobFields(resolved: ResolvedQuota): {
  tenantQuotaBytes: number | null;
  ownerQuotaBytes: number | null;
} {
  return {
    tenantQuotaBytes:
      resolved.tenantSource === 'none' ? null : resolved.tenantLimitBytes,
    ownerQuotaBytes:
      resolved.ownerSource === 'none' ? null : resolved.ownerLimitBytes,
  };
}

/** Rebuild ResolvedQuota from a job payload (or config-only fallback). */
export function quotaFromJobPayload(
  payload: Record<string, unknown> | undefined,
  configTenantQuotaBytes: number | undefined,
): ResolvedQuota {
  const raw = payload?.quota;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    const tenant =
      record.tenantQuotaBytes === null
        ? null
        : typeof record.tenantQuotaBytes === 'number'
          ? record.tenantQuotaBytes
          : undefined;
    const owner =
      record.ownerQuotaBytes === null
        ? null
        : typeof record.ownerQuotaBytes === 'number'
          ? record.ownerQuotaBytes
          : undefined;
    return {
      tenantLimitBytes: tenant === undefined ? null : tenant,
      tenantSource: tenant === undefined ? 'none' : 'policy',
      ownerLimitBytes: owner === undefined ? null : owner,
      ownerSource: owner === undefined ? 'none' : 'policy',
    };
  }
  return resolveQuota(undefined, configTenantQuotaBytes);
}

export async function sumCountedBytes(
  sql: Sql,
  input: {
    tenantId: string;
    ownerId?: string;
    excludeFileId?: string;
  },
): Promise<number> {
  // Expired and aborted rows are terminal and do not reserve storage.
  // Abort also sets deleted_at; expired (failed import, quarantine) may not.
  const clauses = [
    `tenant_id = ?`,
    NOT_TOMBSTONE_PREDICATE,
    `upload_state <> 'expired'`,
    `upload_state <> 'aborted'`,
  ];
  const params: unknown[] = [input.tenantId];
  if (input.ownerId) {
    clauses.push('owner_id = ?');
    params.push(input.ownerId);
  }
  if (input.excludeFileId) {
    clauses.push('id <> ?');
    params.push(input.excludeFileId);
  }
  const row = await sql.get<{ total: number }>(
    `SELECT COALESCE(SUM(bytes), 0) AS total FROM files WHERE ${clauses.join(' AND ')}`,
    params,
  );
  return Number(row?.total ?? 0);
}

/**
 * Serialize quota check + reservation across connections.
 * Postgres: transaction-scoped advisory lock (released on COMMIT/ROLLBACK).
 * MySQL: GET_LOCK, released by the driver after COMMIT/ROLLBACK.
 * SQLite: the file lock around the transaction; a second process can still
 * overshoot during a short busy-timeout window.
 * Call inside the transaction that inserts or bumps reserved bytes.
 */
export async function lockQuota(sql: Sql, tenantId: string): Promise<void> {
  const key = quotaLockKey(tenantId);
  if (sql.dialect === 'postgres') {
    await sql.get(`SELECT pg_advisory_xact_lock(hashtext(?)::bigint)`, [key]);
    return;
  }
  if (sql.dialect === 'mysql') {
    const row = await sql.get<{ quota_lock: number | null }>(
      `SELECT GET_LOCK(?, 30) AS quota_lock`,
      [key],
    );
    if (Number(row?.quota_lock) !== 1) {
      throw fail('STORAGE_UNAVAILABLE', {
        message: 'Timed out waiting for the tenant quota lock.',
      });
    }
    trackMysqlQuotaLock(key);
  }
}

function quotaLockKey(tenantId: string): string {
  const digest = createHash('sha256')
    .update(tenantId)
    .digest('hex')
    .slice(0, 32);
  return `fvq:${digest}`;
}

/**
 * Enforce tenant and optional owner quotas against counted originals + pending.
 * Call inside the same DB transaction that inserts or bumps reserved bytes.
 */
export async function assertQuotaLimits(
  sql: Sql,
  resolved: ResolvedQuota,
  input: {
    tenantId: string;
    ownerId: string;
    incomingBytes: number;
    excludeFileId?: string;
  },
): Promise<void> {
  const enforceTenant =
    resolved.tenantLimitBytes !== null && resolved.tenantSource !== 'none';
  const enforceOwner =
    resolved.ownerLimitBytes !== null && resolved.ownerSource !== 'none';
  if (!enforceTenant && !enforceOwner) return;
  await lockQuota(sql, input.tenantId);
  const incoming = Math.max(0, Math.floor(input.incomingBytes));
  if (enforceTenant && resolved.tenantLimitBytes !== null) {
    const used = await sumCountedBytes(sql, {
      tenantId: input.tenantId,
      ...(input.excludeFileId ? { excludeFileId: input.excludeFileId } : {}),
    });
    if (used + incoming > resolved.tenantLimitBytes) {
      throw fail('QUOTA_EXCEEDED', {
        context: {
          limitBytes: resolved.tenantLimitBytes,
          usedBytes: used,
          requestedBytes: incoming,
          scope: 'tenant',
        },
      });
    }
  }
  if (enforceOwner && resolved.ownerLimitBytes !== null) {
    const used = await sumCountedBytes(sql, {
      tenantId: input.tenantId,
      ownerId: input.ownerId,
      ...(input.excludeFileId ? { excludeFileId: input.excludeFileId } : {}),
    });
    if (used + incoming > resolved.ownerLimitBytes) {
      throw fail('QUOTA_EXCEEDED', {
        context: {
          limitBytes: resolved.ownerLimitBytes,
          usedBytes: used,
          requestedBytes: incoming,
          scope: 'owner',
        },
      });
    }
  }
}
