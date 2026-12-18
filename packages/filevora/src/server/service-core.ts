import type { AttrInput } from '../telemetry/index.js';
import type {
  DedupMode,
  Principal,
  StorageDriver,
  Visibility,
} from '../types/index.js';
import type { FileRow, QuotaMetricMode } from './service-model.js';
import type { RequestContext } from './request-context.js';
import type { ServiceHandle } from './service-runtime.js';
import type { Sql } from '../metadata/sqlite.js';
import { LIVE_FILE_PREDICATE } from './live-file.js';
import { assertKnownPreset } from '../presets/expand.js';
import {
  assertQuotaLimits,
  quotaRejectionSource,
  type ResolvedQuota,
  resolveQuota,
} from './quota.js';
import { closeProcessingQueue, queueScope } from '../queue/processing-queue.js';
import { contentOwnsKey, deleteExclusiveFileObjects } from './content-ref.js';
import { deleteKeys } from '../storage/batch-delete.js';
import { describeIntent } from '../descriptions/policy.js';
import { fail } from '../errors/error.js';
import { findPreset } from '../presets/catalog.js';
import { invalidateUsageCache } from '../security/usage-cache.js';
import { nowIso } from '../ids.js';
import { openBackend } from '../metadata/backend.js';
import { randomBytes } from 'node:crypto';
import { resolveFileParent } from './folders.js';
import { signDeliveryToken, versionTokenName } from '../security/delivery.js';
import {
  type ArchiveStreamLimiter,
  createMemoryArchiveStreamLimiter,
  createRedisArchiveStreamLimiter,
} from '../archive/stream-limit.js';
import { willSkipQuotaForReturnExistingDedup } from './dedup.js';

/**
 * `filevora.preset` only for a built-in or configured preset name. A name
 * from the request body is untrusted text until validated: an unknown one
 * is rejected and never recorded (05b privacy harness).
 */
export function knownPreset(
  rt: ServiceHandle,
  name: unknown,
): string | undefined {
  return typeof name === 'string' && findPreset(name, rt.config.presets)
    ? name
    : undefined;
}

/**
 * Operation span `filevora.<op>` (reused when one is active, D8). Adds the
 * caller's tenant, which the `recordTenant` gate drops by default.
 */
export function traced<T>(
  rt: ServiceHandle,
  ctx: RequestContext | undefined,
  op: string,
  attrs: AttrInput | (() => AttrInput),
  fn: () => Promise<T>,
): Promise<T> {
  return rt.tel.operation(
    op,
    () => ({
      ...(typeof attrs === 'function' ? attrs() : attrs),
      'filevora.tenant.id': ctx?.principal?.tenantId,
    }),
    fn,
  );
}

/** `filevora.trash.operations` (D17): files affected by one trash operation. */
export function countTrash(
  rt: ServiceHandle,
  operation: 'trash' | 'restore' | 'purge' | 'empty',
  reason: 'user' | 'retention' | 'expired',
  files: number,
  tenantId: string | undefined,
): void {
  const tel = rt.tel;
  if (files <= 0 || !tel.metering) return;
  tel.count('filevora.trash.operations', files, {
    'filevora.trash.operation': operation,
    'filevora.trash.reason': reason,
    'filevora.tenant.id': tenantId,
  });
}

export async function db(rt: ServiceHandle): Promise<Sql> {
  if (rt.sql) return rt.sql;
  rt.ensureStorage();
  // Concurrent first calls share one open (one connection pool, one
  // startup migration and its `filevora.db.migrate` span). A failed open
  // is retried by the next call.
  rt.sqlOpening ??= openBackend(rt.config)
    .then((sql) => {
      rt.sql = sql;
      rt.secret = rt.secretFor();
      return sql;
    })
    .finally(() => {
      rt.sqlOpening = undefined;
    });
  return rt.sqlOpening;
}

export function ensureStorage(rt: ServiceHandle): void {
  rt.storageReady = true;
}

export function signingKeys(rt: ServiceHandle): string[] {
  if (rt.config.signingSecrets.length > 0) return rt.config.signingSecrets;
  return [rt.secretFor()];
}

export function archiveLimiter(rt: ServiceHandle): ArchiveStreamLimiter {
  if (rt.archiveStreamLimiter) return rt.archiveStreamLimiter;
  const max = rt.config.archive.maxConcurrentPerTenant;
  const redisUrl = rt.config.queue.redisUrl;
  rt.archiveStreamLimiter = redisUrl
    ? createRedisArchiveStreamLimiter({ url: redisUrl, maxConcurrent: max })
    : createMemoryArchiveStreamLimiter(max);
  return rt.archiveStreamLimiter;
}

export function freshSalt(_rt: ServiceHandle): string {
  return randomBytes(16).toString('base64url');
}

export function secretFor(rt: ServiceHandle): string {
  if (rt.secret) return rt.secret;
  if (rt.config.signingSecret) return rt.config.signingSecret;
  if (rt.config.env === 'test') return 'filevora-test-signing-secret';
  if (rt.config.env === 'production') {
    throw fail('INVALID_CONFIG', {
      message: 'Set FILEVORA_SIGNING_SECRET.',
    });
  }
  return randomBytes(32).toString('base64url');
}

export async function locateOriginal(
  rt: ServiceHandle,
  assetId: string,
  ctx: RequestContext,
): Promise<{ row: FileRow | null; key: string }> {
  const sql = await rt.db();
  const row = await sql.get<FileRow>(
    `SELECT * FROM files WHERE id = ? AND tenant_id = ? AND ${LIVE_FILE_PREDICATE}`,
    [assetId, ctx.principal.tenantId],
  );
  if (!row?.original_object_key) {
    throw fail('FILE_NOT_FOUND', {
      message: 'The asset was not found in the metadata database.',
      context: { assetId },
    });
  }
  return { row, key: row.original_object_key };
}

export async function driver(rt: ServiceHandle): Promise<StorageDriver> {
  rt.ensureStorage();
  if (rt.storage) return rt.storage;
  return rt.s3();
}

/**
 * File-exclusive objects. `contentId` null keeps the `{fileId}_` prefix
 * delete (the original is included even when the listing misses it).
 * A content id never sends a content key through that prefix delete.
 */
export async function deleteAssetObjects(
  rt: ServiceHandle,
  tenantId: string,
  assetId: string,
  originalKey: string | null,
  contentId: string | null,
): Promise<{ bytesFreed: number }> {
  return deleteExclusiveFileObjects(await rt.db(), await rt.driver(), {
    tenantId,
    fileId: assetId,
    originalKey,
    contentId,
  });
}

/** Skip the delete when the key belongs to a content row. */
export async function deleteIfUnshared(
  rt: ServiceHandle,
  key: string | null | undefined,
): Promise<void> {
  if (!key || !rt.storage) return;
  if (await contentOwnsKey(await rt.db(), key)) return;
  await rt.storage.deleteObject(key).catch(() => undefined);
}

/**
 * Remove staged multipart parts in batches. A failed key still fails the
 * call, now as `STORAGE_UNAVAILABLE` (503, retryable) instead of the raw
 * driver error; a retry deletes the remaining parts (missing keys count as
 * deleted).
 */
export async function deleteUploadParts(
  rt: ServiceHandle,
  storage: StorageDriver,
  keys: string[],
): Promise<void> {
  const result = await deleteKeys(storage, keys);
  if (result.errors.length > 0) {
    throw fail('STORAGE_UNAVAILABLE', {
      message: 'Could not delete the uploaded parts.',
    });
  }
}

export async function close(rt: ServiceHandle): Promise<void> {
  for (const stop of rt.remoteStops) stop.abort();
  // An aborted import still records its outcome. Wait (bounded) so it does
  // not run after the database closed: `db()` would open it again, which
  // leaks a connection and recreates a removed SQLite directory.
  if (rt.remoteTasks.size > 0) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...rt.remoteTasks]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 5_000);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
  }
  if (rt.worker && !rt.worker.killed) rt.worker.kill('SIGTERM');
  await rt.sql?.close();
  rt.sql = undefined;
  await rt.storage?.close?.();
  rt.storage = undefined;
  await rt.archiveStreamLimiter?.close();
  rt.archiveStreamLimiter = undefined;
  await closeProcessingQueue({
    env: rt.config.env,
    scope: queueScope(rt.config),
  });
}

export async function s3(
  rt: ServiceHandle,
): Promise<NonNullable<ServiceHandle['storage']>> {
  if (rt.storage?.capabilities().driver === 's3') return rt.storage;
  const { createS3Storage } = await import('../storage/s3.js');
  rt.storage = createS3Storage(rt.config.storage.s3);
  return rt.storage;
}

export async function audit(
  rt: ServiceHandle,
  sql: Sql,
  principal: Principal,
  fileId: string,
  action: string,
  details: Record<string, unknown>,
): Promise<void> {
  const { recordSystemEvent } = await import('../webhooks/notify.js');
  await recordSystemEvent(sql, rt.config, {
    tenantId: principal.tenantId,
    fileId,
    type: `audit.${action}`,
    payload: { action, details },
    actor: principal.id,
  }).catch(() => undefined);
}

export async function parentForNewFile(
  rt: ServiceHandle,
  sql: Sql,
  ctx: RequestContext,
  parentId: string | null | undefined,
): Promise<string | null> {
  return resolveFileParent(rt.config, sql, ctx.principal.tenantId, parentId);
}

/**
 * Process ceiling, tightened by `policy.maxFileBytes` when the host sends it.
 * An omitted policy field keeps `defaults.maxFileBytes`.
 */
export function maxFileBytesFor(
  rt: ServiceHandle,
  ctx: RequestContext,
): number {
  return Math.min(
    rt.config.defaults.maxFileBytes,
    ctx.policy?.maxFileBytes ?? Number.POSITIVE_INFINITY,
  );
}

/** Policy preset wins so the plan, not the client body, chooses the encode. */
export function presetName(
  rt: ServiceHandle,
  ctx: RequestContext,
  requested: string | undefined,
): string {
  const preset = ctx.policy?.preset ?? requested ?? rt.config.defaults.preset;
  assertKnownPreset(preset, rt.config.presets);
  return preset;
}

/**
 * `policy.describe` is the host decision. True forces a description.
 * False refuses one. Absent keeps the body and the process default.
 */
export function wantsDescribe(
  rt: ServiceHandle,
  ctx: RequestContext,
  requested: boolean | undefined,
): boolean {
  if (ctx.policy?.describe === false) return false;
  if (ctx.policy?.describe === true) return describeIntent(true, rt.config);
  return describeIntent(requested, rt.config);
}

export function contentPath(
  rt: ServiceHandle,
  assetId: string,
  version: string,
  salt: string,
  exp: number,
  download?: string,
  ip?: string,
  disposition?: 'inline' | 'attachment',
): string {
  const token = signDeliveryToken(rt.signingKeys()[0] ?? '', {
    fileId: assetId,
    version: versionTokenName(version),
    exp,
    salt,
    ...(download ? { download } : {}),
    ...(ip ? { ip } : {}),
    ...(disposition ? { disposition } : {}),
  });
  return `/content/${token}`;
}

export async function touchAccess(
  rt: ServiceHandle,
  assetId: string,
): Promise<void> {
  await (
    await rt.db()
  )
    .run('UPDATE files SET last_accessed_at = ?, updated_at = ? WHERE id = ?', [
      nowIso(),
      nowIso(),
      assetId,
    ])
    .catch(() => undefined);
}

export function assertRange(
  rt: ServiceHandle,
  start: number,
  end: number,
  total: number,
): void {
  if (start < 0 || start >= total || end < start || end >= total) {
    throw fail('INVALID_CONFIG', {
      message: 'The requested byte range is outside the object.',
    });
  }
}

export function resolvedQuota(
  rt: ServiceHandle,
  ctx: RequestContext,
): ResolvedQuota {
  return resolveQuota(ctx.policy, rt.config.defaults.tenantQuotaBytes);
}

/** Invalidate Redis usage reports for a tenant after counted-byte mutations. */
export async function bumpUsageCache(
  rt: ServiceHandle,
  tenantId: string,
): Promise<void> {
  await invalidateUsageCache(tenantId, queueScope(rt.config));
}

export function quotaOwnerId(
  rt: ServiceHandle,
  ctx: RequestContext,
  explicit?: string,
): string {
  return explicit || ctx.ownerId || ctx.policy?.ownerId || ctx.principal.id;
}

/**
 * Enforce quota. Call inside the same transaction that reserves or raises
 * counted bytes. Postgres and MySQL also take a tenant lock for that
 * transaction so a second connection cannot pass the same check.
 * SQLite still has a small multi-process overshoot window under file-lock delays.
 */
export async function assertQuota(
  rt: ServiceHandle,
  ctx: RequestContext,
  incoming: number,
  opts: {
    excludeFileId?: string;
    ownerId?: string;
    sql?: Sql;
    /** `filevora.upload.mode` of a rejection (telemetry only). */
    mode?: QuotaMetricMode;
  } = {},
): Promise<void> {
  const sql = opts.sql ?? (await rt.db());
  const resolved = rt.resolvedQuota(ctx);
  try {
    await assertQuotaLimits(sql, resolved, {
      tenantId: ctx.principal.tenantId,
      ownerId: rt.quotaOwnerId(ctx, opts.ownerId),
      incomingBytes: incoming,
      ...(opts.excludeFileId ? { excludeFileId: opts.excludeFileId } : {}),
    });
  } catch (error) {
    // Counted, then rethrown unchanged (same code, context, and body).
    const tel = rt.tel;
    if (tel.metering) {
      const source = quotaRejectionSource(error, resolved);
      if (source) {
        tel.count('filevora.quota.rejections', 1, {
          'filevora.upload.mode': opts.mode,
          'filevora.quota.source': source,
          'filevora.tenant.id': ctx.principal.tenantId,
        });
      }
    }
    throw error;
  }
}

export async function shouldSkipQuotaForReturnExisting(
  rt: ServiceHandle,
  ctx: RequestContext,
  sql: Sql,
  input: {
    fileId: string;
    ownerId: string;
    checksum: string;
    bytes: number;
    detectedMime: string;
    onDuplicate?: DedupMode;
  },
): Promise<boolean> {
  return willSkipQuotaForReturnExistingDedup(
    sql,
    rt.config,
    ctx,
    {
      fileId: input.fileId,
      tenantId: ctx.principal.tenantId,
      ownerId: input.ownerId,
      checksum: input.checksum,
      bytes: input.bytes,
      detectedMime: input.detectedMime,
      onDuplicate: input.onDuplicate,
    },
    ctx.authorize,
  );
}

export function resolveVisibility(
  rt: ServiceHandle,
  requested: Visibility | undefined,
): Visibility {
  if (requested === 'public') {
    if (!rt.config.defaults.allowPublicFiles) {
      throw fail('FORBIDDEN', { message: 'Public files are disabled.' });
    }
    return 'public';
  }
  return 'private';
}
