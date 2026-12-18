import type { FileRow } from './service-model.js';
import type { RequestContext } from './request-context.js';
import type { ServiceHandle } from './service-runtime.js';
import type { TrashReason } from '../types/index.js';
import { LIVE_FILE_PREDICATE, NOT_TOMBSTONE_PREDICATE } from './live-file.js';
import { cleanupExpiredArchives } from '../archive/cleanup.js';
import { combinedHlsPresetNames } from '../presets/catalog.js';
import { invalidateDeliveryCache } from '../security/delivery-cache.js';
import { nowIso } from '../ids.js';
import { runCleanup } from '../retention/cleanup.js';

export async function retentionSweep(
  rt: ServiceHandle,
  opts: { dryRun?: boolean } = {},
  ctx: RequestContext,
): Promise<{
  dryRun: boolean;
  archivesExpired: number;
  objectsDeleted: number;
  filesEligible: number;
  bytesEligible: number;
  filesDeleted: number;
  trashPurged: number;
  filesTrashed: number;
  hlsPackagesDeleted?: number;
  items: Array<{ fileId: string; bytes: number; reason: string }>;
  orphans: Array<{ path: string; reason: string }>;
}> {
  return rt.traced(ctx, 'retention.run', {}, async () => {
    const report = await rt.runRetentionCleanup({
      dryRun: opts.dryRun,
      tenantId: ctx.principal.tenantId,
      actorId: ctx.principal.id,
    });
    rt.tel.setAttributes({ 'filevora.count': report.items.length });
    return report;
  });
}

/**
 * Cross-tenant retention + expired-trash sweep for the worker scheduler.
 * Uses purgeFile so audit rows and file.trashed / file.purged webhooks fire.
 */
export async function retentionCleanupAll(
  rt: ServiceHandle,
  opts: { dryRun?: boolean } = {},
): Promise<{
  dryRun: boolean;
  archivesExpired: number;
  objectsDeleted: number;
  filesEligible: number;
  bytesEligible: number;
  filesDeleted: number;
  trashPurged: number;
  filesTrashed: number;
  hlsPackagesDeleted?: number;
  items: Array<{ fileId: string; bytes: number; reason: string }>;
  orphans: Array<{ path: string; reason: string }>;
}> {
  return rt.traced(undefined, 'retention.run', {}, async () => {
    const report = await rt.runRetentionCleanup({
      dryRun: opts.dryRun,
      actorId: 'system',
    });
    rt.tel.setAttributes({ 'filevora.count': report.items.length });
    return report;
  });
}

export async function runRetentionCleanup(
  rt: ServiceHandle,
  input: {
    dryRun?: boolean;
    /** When set, only that tenant; omit for every tenant (worker). */
    tenantId?: string;
    actorId: string;
  },
): Promise<{
  dryRun: boolean;
  archivesExpired: number;
  objectsDeleted: number;
  filesEligible: number;
  bytesEligible: number;
  filesDeleted: number;
  trashPurged: number;
  filesTrashed: number;
  hlsPackagesDeleted?: number;
  items: Array<{ fileId: string; bytes: number; reason: string }>;
  orphans: Array<{ path: string; reason: string }>;
}> {
  const storage = await rt.driver();
  const sql = await rt.db();
  const report = await runCleanup({
    sql,
    storage,
    retention: rt.config.retention,
    uploadTtlSeconds: rt.config.upload.ttlSeconds,
    ...(input.tenantId ? { tenantId: input.tenantId } : {}),
    hlsPresetNames: combinedHlsPresetNames(rt.config.presets),
    purgeEmbeddings: true,
    dryRun: Boolean(input.dryRun),
    // No `remove` hook: cleanup deletes orphans through `storage` in batches.
    purgeAsset: async (row, reason) => {
      const tenantId = input.tenantId ?? row.tenant_id;
      if (!tenantId) return false;
      const full = await sql.get<FileRow>(
        `SELECT * FROM files WHERE id = ? AND tenant_id = ? AND ${NOT_TOMBSTONE_PREDICATE}`,
        [row.id, tenantId],
      );
      if (!full) return false;
      const fromTrash = Boolean(full.trashed_at);
      const purged = await rt.purgeFile(
        full,
        { id: input.actorId, tenantId },
        fromTrash ? 'file.purge' : 'file.delete',
        { retention: true, reason },
        fromTrash ? { requireExpired: true, now: nowIso() } : {},
      );
      // Expired trash purged by the sweep is `expired`; a live file
      // removed by a retention rule is `retention`.
      if (purged) {
        rt.countTrash(
          'purge',
          fromTrash ? 'expired' : 'retention',
          1,
          tenantId,
        );
      }
      return purged !== false;
    },
    trashForRetention: async (row, purgeAfterIso) => {
      const tenantId = input.tenantId ?? row.tenant_id;
      if (!tenantId) return false;
      const stamp = nowIso();
      const salt = rt.freshSalt();
      await sql.run(
        `UPDATE files SET trashed_at = ?, purge_after = ?, trash_reason = ?,
            trashed_by = NULL, url_salt = ?, updated_at = ?
           WHERE id = ? AND tenant_id = ? AND ${LIVE_FILE_PREDICATE}`,
        [
          stamp,
          purgeAfterIso,
          'retention' satisfies TrashReason,
          salt,
          stamp,
          row.id,
          tenantId,
        ],
      );
      const updated = await sql.get<FileRow>(
        'SELECT * FROM files WHERE id = ?',
        [row.id],
      );
      // Concurrent trash won (or row vanished): do not audit or count as trashed.
      if (!updated || updated.url_salt !== salt) return false;
      rt.countTrash('trash', 'retention', 1, tenantId);
      await rt.audit(
        sql,
        { id: input.actorId, tenantId },
        row.id,
        'file.trash',
        {
          trashReason: 'retention',
          purgeAfter: purgeAfterIso,
        },
      );
      await invalidateDeliveryCache(updated.tenant_id, updated.id);
      await rt.bumpUsageCache(updated.tenant_id);
      // Same delivery + job interruption as user trash (salt already rotated above).
      await rt.cancelJobsForTrashedFile(updated, {
        principal: { id: input.actorId, tenantId },
      });
      await rt.queueTrashWebhook(
        row.id,
        { principal: { id: input.actorId, tenantId } },
        'file.trashed',
        { trashReason: 'retention', purgeAfter: purgeAfterIso },
      );
      return true;
    },
  });
  const archiveCleanup = await cleanupExpiredArchives({
    sql,
    storage,
    dryRun: Boolean(input.dryRun),
    ...(input.tenantId ? { tenantId: input.tenantId } : {}),
  });
  if (!input.dryRun) {
    const { reconcileJobsAndEvents } = await import('../jobs/reconcile.js');
    await reconcileJobsAndEvents({ sql, config: rt.config }).catch(
      () => undefined,
    );
  }
  return { ...report, ...archiveCleanup };
}
