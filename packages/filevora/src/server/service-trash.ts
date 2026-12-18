import type { FileRow } from './service-model.js';
import type { RecordedEvent } from '../webhooks/notify.js';
import type { WebhookBodyExtras } from '../webhooks/payload.js';
import { HLS_JOB_TYPE, hlsJobOptions, hlsJobPayload } from '../hls/job.js';
import {
  LIVE_FILE_PREDICATE,
  NOT_TOMBSTONE_PREDICATE,
  TRASHED_FILE_PREDICATE,
} from './live-file.js';
import type { RequestContext } from './request-context.js';
import type { ServiceHandle } from './service-runtime.js';
import { addSeconds, createId, nowIso } from '../ids.js';
import {
  assertExplicitTrashAllowed,
  assertTrashRetentionDays,
  trashEnabledFor,
  trashRetentionDaysFor,
} from './trash-policy.js';
import { bulkAuditDetails } from '../bulk/events.js';
import { detachContent, finalizeContentRelease } from './content-ref.js';
import { fail } from '../errors/error.js';
import { invalidateDeliveryCache } from '../security/delivery-cache.js';
import { mapTrashReason, safeMeta } from './service-helpers.js';
import {
  queueScope,
  readProcessingJob,
  removeProcessingJob,
  stopRunner,
} from '../queue/processing-queue.js';
import {
  type BatchFileOpResult,
  type DeleteFileOptions,
  type EmptyTrashOptions,
  type EmptyTrashReport,
  type FileRecord,
  type Principal,
  type PurgeExpiredTrashReport,
  type PurgeFileResult,
  type TrashReason,
  type TrashStatsReport,
} from '../types/index.js';

/**
 * Permanent delete (S3 objects, embeddings, variant tombstones, asset
 * tombstone, audit, delivery cache). Shared by DELETE, purge, emptyTrash,
 * and the retention sweep.
 *
 * Claims the row with a conditional UPDATE before removing object bytes so a
 * concurrent restore cannot leave a live file without storage.
 * Returns false when another writer already purged or restored the row.
 */
export async function purgeFile(
  rt: ServiceHandle,
  row: FileRow,
  principal: Principal,
  auditAction: string = 'file.delete',
  details: Record<string, unknown> = {},
  opts: {
    onlyIfTrashed?: boolean;
    /** Sweep path: claim only expired trash (purge_after <= now). */
    requireExpired?: boolean;
    now?: string;
  } = {},
): Promise<PurgeFileResult | false> {
  const sql = await rt.db();
  const now = opts.now ?? nowIso();
  const claimWhere = opts.requireExpired
    ? `id = ? AND ${TRASHED_FILE_PREDICATE} AND purge_after IS NOT NULL AND purge_after <= ?`
    : opts.onlyIfTrashed
      ? `id = ? AND ${TRASHED_FILE_PREDICATE}`
      : `id = ? AND ${NOT_TOMBSTONE_PREDICATE}`;
  const claimParams = opts.requireExpired
    ? [now, now, row.id, now]
    : [now, now, row.id];
  const trashExtras: WebhookBodyExtras = {
    trashReason: mapTrashReason(row.trash_reason),
    purgeAfter: row.purge_after ?? null,
  };
  let claimed = false;
  let contentId: string | null = null;
  let release = false;
  let purgedEvent: RecordedEvent | undefined;
  await sql.transaction(async () => {
    await sql.run(
      `UPDATE files SET deleted_at = ?, processing_state = 'deleted', updated_at = ?,
          trashed_at = NULL, purge_after = NULL, trash_reason = NULL, trashed_by = NULL
         WHERE ${claimWhere}`,
      claimParams,
    );
    const updated = await sql.get<FileRow>('SELECT * FROM files WHERE id = ?', [
      row.id,
    ]);
    if (!updated || updated.deleted_at !== now) return;
    claimed = true;
    contentId = updated.content_id ?? null;
    if (contentId) {
      const detached = await detachContent(sql, contentId);
      release = detached.release;
    }
    await sql.run(`UPDATE variants SET status = 'deleted' WHERE file_id = ?`, [
      row.id,
    ]);
    await sql.run('DELETE FROM filevora_asset_embeddings WHERE asset_id = ?', [
      row.id,
    ]);
    await rt.audit(sql, principal, row.id, auditAction, details);
    if (auditAction === 'file.purge') {
      purgedEvent = await rt.recordLifecycleEvent(
        sql,
        row.id,
        { principal },
        'file.purged',
        trashExtras,
      );
    }
  });
  if (!claimed) return false;
  const exclusive = await rt.deleteAssetObjects(
    row.tenant_id,
    row.id,
    row.original_object_key,
    contentId,
  );
  let bytesFreed = exclusive.bytesFreed;
  let contentStillReferenced = false;
  if (contentId) {
    if (release) {
      const finalized = await finalizeContentRelease(
        sql,
        await rt.driver(),
        contentId,
      );
      if (finalized.released) bytesFreed += finalized.bytesFreed;
      else contentStillReferenced = true;
    } else {
      contentStillReferenced = true;
    }
  }
  await invalidateDeliveryCache(row.tenant_id, row.id);
  await rt.bumpUsageCache(row.tenant_id);
  await rt.deliverLifecycleEvent(purgedEvent);
  if (!contentId) return {};
  return { bytesFreed, contentStillReferenced };
}

export async function deleteOwned(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
  opts?: DeleteFileOptions,
): Promise<PurgeFileResult> {
  return rt.traced(ctx, 'file.delete', { 'filevora.file.id': fileId }, () =>
    rt.deleteFile(fileId, ctx, opts),
  );
}

export async function deleteFile(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
  opts?: DeleteFileOptions,
): Promise<PurgeFileResult> {
  assertTrashRetentionDays(ctx.policy);
  const permanent =
    opts?.permanent === true ||
    !trashEnabledFor(ctx.policy, rt.config.trash.enabled);
  if (!permanent) {
    await rt.trashFile(fileId, ctx);
    return {};
  }
  const sql = await rt.db();
  const row = await sql.get<FileRow>(
    `SELECT * FROM files WHERE id = ? AND tenant_id = ? AND ${NOT_TOMBSTONE_PREDICATE}`,
    [fileId, ctx.principal.tenantId],
  );
  if (!row) throw fail('FILE_NOT_FOUND');
  const purged = await rt.purgeFile(row, ctx.principal, 'file.delete');
  if (!purged) throw fail('FILE_NOT_FOUND');
  return purged;
}

export async function trash(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
): Promise<FileRecord> {
  return rt.traced(ctx, 'file.trash', { 'filevora.file.id': fileId }, () =>
    rt.trashFile(fileId, ctx),
  );
}

export async function trashFile(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
): Promise<FileRecord> {
  assertTrashRetentionDays(ctx.policy);
  assertExplicitTrashAllowed(ctx.policy);
  const sql = await rt.db();
  const row = await sql.get<FileRow>(
    `SELECT * FROM files WHERE id = ? AND tenant_id = ? AND ${NOT_TOMBSTONE_PREDICATE}`,
    [fileId, ctx.principal.tenantId],
  );
  if (!row || row.upload_state === 'aborted') throw fail('FILE_NOT_FOUND');
  if (row.trashed_at) {
    return rt.readFile(fileId, ctx, { includeTrashed: true });
  }
  if (row.upload_state !== 'verified') {
    throw fail('TRASH_INCOMPLETE_UPLOAD', {
      context: { fileId, uploadState: row.upload_state },
    });
  }
  const now = nowIso();
  const purgeAfter = addSeconds(
    now,
    trashRetentionDaysFor(ctx.policy, rt.config.trash.retentionDays) * 86_400,
  );
  const salt = rt.freshSalt();
  let applied = false;
  let trashedEvent: RecordedEvent | undefined;
  await sql.transaction(async () => {
    await sql.run(
      `UPDATE files SET trashed_at = ?, purge_after = ?, trash_reason = ?, trashed_by = ?,
          url_salt = ?, updated_at = ?
         WHERE id = ? AND ${LIVE_FILE_PREDICATE}`,
      [
        now,
        purgeAfter,
        'user' satisfies TrashReason,
        ctx.principal.id,
        salt,
        now,
        row.id,
      ],
    );
    const updated = await sql.get<FileRow>('SELECT * FROM files WHERE id = ?', [
      row.id,
    ]);
    if (!updated || updated.deleted_at) throw fail('FILE_NOT_FOUND');
    // Concurrent trash won: treat as the documented no-op (do not extend purge_after).
    if (updated.trashed_at && updated.url_salt !== salt) return;
    if (!updated.trashed_at) throw fail('FILE_NOT_FOUND');
    applied = true;
    await rt.audit(
      sql,
      ctx.principal,
      row.id,
      'file.trash',
      bulkAuditDetails(ctx, {
        trashReason: 'user',
        purgeAfter,
      }),
    );
    // Outbox: the public event commits with the trash itself.
    trashedEvent = await rt.recordLifecycleEvent(
      sql,
      row.id,
      ctx,
      'file.trashed',
      { trashReason: 'user', purgeAfter },
    );
  });
  // Delivery revocation: rotating url_salt invalidates HMAC /content, proxy, tickets,
  // and /public immediately. Cached delivery maps are dropped. Minting while trashed
  // fails via live-file get()/LIVE_FILE_PREDICATE.
  // S3 caveat: already-issued S3 presigned URLs cannot be revoked before their TTL;
  // hosts that need instant cut-off should use proxy delivery (signProxyUrl).
  await invalidateDeliveryCache(row.tenant_id, row.id);
  if (applied) {
    rt.countTrash('trash', 'user', 1, row.tenant_id);
    await rt.bumpUsageCache(row.tenant_id);
    await rt.cancelJobsForTrashedFile(row, ctx);
    await rt.deliverLifecycleEvent(trashedEvent);
  }
  return rt.readFile(fileId, ctx, { includeTrashed: true });
}

export async function restore(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
): Promise<FileRecord> {
  return rt.traced(ctx, 'file.restore', { 'filevora.file.id': fileId }, () =>
    rt.restoreFile(fileId, ctx),
  );
}

export async function restoreFile(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
): Promise<FileRecord> {
  assertExplicitTrashAllowed(ctx.policy);
  assertTrashRetentionDays(ctx.policy);
  const sql = await rt.db();
  const row = await sql.get<FileRow>(
    `SELECT * FROM files WHERE id = ? AND tenant_id = ? AND ${NOT_TOMBSTONE_PREDICATE}`,
    [fileId, ctx.principal.tenantId],
  );
  if (!row || row.upload_state === 'aborted') throw fail('FILE_NOT_FOUND');
  if (!row.trashed_at) {
    return rt.readFile(fileId, ctx);
  }
  const now = nowIso();
  if (row.purge_after && now >= row.purge_after) {
    throw fail('TRASH_EXPIRED', {
      context: { fileId, purgeAfter: row.purge_after },
    });
  }
  // Fresh salt so pre-trash HMAC/proxy/ticket/public links stay dead after restore.
  const salt = rt.freshSalt();
  let applied = false;
  let restoredEvent: RecordedEvent | undefined;
  await sql.transaction(async () => {
    await sql.run(
      `UPDATE files SET trashed_at = NULL, purge_after = NULL, trash_reason = NULL,
          trashed_by = NULL, url_salt = ?, updated_at = ?
         WHERE id = ? AND ${TRASHED_FILE_PREDICATE}
           AND (purge_after IS NULL OR purge_after > ?)`,
      [salt, now, row.id, now],
    );
    const updated = await sql.get<FileRow>('SELECT * FROM files WHERE id = ?', [
      row.id,
    ]);
    if (!updated || updated.deleted_at) throw fail('FILE_NOT_FOUND');
    if (updated.trashed_at) {
      if (updated.purge_after && now >= updated.purge_after) {
        throw fail('TRASH_EXPIRED', {
          context: { fileId, purgeAfter: updated.purge_after },
        });
      }
      throw fail('FILE_NOT_FOUND');
    }
    // Concurrent restore already cleared trash: live no-op, skip duplicate audit.
    if (updated.url_salt !== salt) return;
    applied = true;
    await rt.audit(
      sql,
      ctx.principal,
      row.id,
      'file.restore',
      bulkAuditDetails(ctx, {
        ...(row.trash_reason
          ? { trashReason: mapTrashReason(row.trash_reason) }
          : {}),
      }),
    );
    restoredEvent = await rt.recordLifecycleEvent(
      sql,
      row.id,
      ctx,
      'file.restored',
    );
  });
  await invalidateDeliveryCache(row.tenant_id, row.id);
  if (applied) {
    rt.countTrash('restore', 'user', 1, row.tenant_id);
    await rt.bumpUsageCache(row.tenant_id);
    await rt.resumeProcessingAfterRestore(fileId, ctx);
    await rt.deliverLifecycleEvent(restoredEvent);
  }
  return rt.readFile(fileId, ctx);
}

export async function purge(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
): Promise<PurgeFileResult> {
  return rt.traced(ctx, 'file.purge', { 'filevora.file.id': fileId }, () =>
    rt.purgeOne(fileId, ctx),
  );
}

export async function purgeOne(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
): Promise<PurgeFileResult> {
  const sql = await rt.db();
  const row = await sql.get<FileRow>(
    `SELECT * FROM files WHERE id = ? AND tenant_id = ? AND ${NOT_TOMBSTONE_PREDICATE}`,
    [fileId, ctx.principal.tenantId],
  );
  if (!row) throw fail('FILE_NOT_FOUND');
  const purged = await rt.purgeFile(
    row,
    ctx.principal,
    'file.purge',
    bulkAuditDetails(ctx, {
      fromTrash: Boolean(row.trashed_at),
    }),
  );
  if (!purged) throw fail('FILE_NOT_FOUND');
  rt.countTrash('purge', 'user', 1, row.tenant_id);
  return purged;
}

export async function emptyTrash(
  rt: ServiceHandle,
  ctx: RequestContext,
  options: EmptyTrashOptions = {},
): Promise<EmptyTrashReport> {
  return rt.traced(ctx, 'trash.empty', {}, async () => {
    const report = await rt.purgeTrash(ctx, options);
    // Files purged (would be purged, in a dry run).
    rt.tel.setAttributes({ 'filevora.count': report.filesPurged });
    return report;
  });
}

export async function purgeTrash(
  rt: ServiceHandle,
  ctx: RequestContext,
  options: EmptyTrashOptions,
): Promise<EmptyTrashReport> {
  assertExplicitTrashAllowed(ctx.policy);
  assertTrashRetentionDays(ctx.policy);
  const sql = await rt.db();
  const params: unknown[] = [ctx.principal.tenantId];
  let query = `SELECT * FROM files WHERE tenant_id = ? AND ${TRASHED_FILE_PREDICATE}`;
  if (options.ownerId) {
    query += ' AND owner_id = ?';
    params.push(options.ownerId);
  }
  const rows = await sql.all<FileRow>(query, params);
  if (options.dryRun) {
    const items = rows.map((row) => ({
      fileId: row.id,
      bytes: row.bytes,
    }));
    return {
      dryRun: true,
      filesPurged: items.length,
      bytesPurged: items.reduce((sum, item) => sum + item.bytes, 0),
      items,
    };
  }
  const items: EmptyTrashReport['items'] = [];
  for (const row of rows) {
    const purged = await rt.purgeFile(
      row,
      ctx.principal,
      'file.purge',
      { emptyTrash: true },
      { onlyIfTrashed: true },
    );
    if (purged) items.push({ fileId: row.id, bytes: row.bytes });
  }
  const bytesPurged = items.reduce((sum, item) => sum + item.bytes, 0);
  rt.countTrash('empty', 'user', items.length, ctx.principal.tenantId);
  await rt.audit(sql, ctx.principal, '', 'trash.empty', {
    filesPurged: items.length,
    bytesPurged,
    ...(options.ownerId ? { ownerId: options.ownerId } : {}),
  });
  return {
    dryRun: false,
    filesPurged: items.length,
    bytesPurged,
    items,
  };
}

/**
 * Permanently delete trashed files whose purge_after has elapsed.
 * Scoped to the request tenant. Does not run retention max-age/unused.
 */
export async function purgeExpiredTrash(
  rt: ServiceHandle,
  opts: { dryRun?: boolean } = {},
  ctx: RequestContext,
): Promise<PurgeExpiredTrashReport> {
  // Not a route operation: an internal span (D5), the caller's child.
  return rt.tel.span('filevora.trash.purge_expired', {}, async (span) => {
    const report = await rt.purgeExpired(opts, ctx);
    span.set({ 'filevora.count': report.filesPurged });
    return report;
  });
}

export async function purgeExpired(
  rt: ServiceHandle,
  opts: { dryRun?: boolean },
  ctx: RequestContext,
): Promise<PurgeExpiredTrashReport> {
  const sql = await rt.db();
  const now = nowIso();
  const rows = await sql.all<FileRow>(
    `SELECT * FROM files WHERE tenant_id = ? AND ${TRASHED_FILE_PREDICATE}
        AND purge_after IS NOT NULL AND purge_after <= ?`,
    [ctx.principal.tenantId, now],
  );
  if (opts.dryRun) {
    const items = rows.map((row) => ({
      fileId: row.id,
      bytes: row.bytes,
    }));
    return {
      dryRun: true,
      filesPurged: items.length,
      bytesPurged: items.reduce((sum, item) => sum + item.bytes, 0),
      items,
    };
  }
  const items: PurgeExpiredTrashReport['items'] = [];
  for (const row of rows) {
    const purged = await rt.purgeFile(
      row,
      ctx.principal,
      'file.purge',
      { retention: true, reason: 'trash-expired' },
      { requireExpired: true, now },
    );
    if (purged) items.push({ fileId: row.id, bytes: row.bytes });
  }
  rt.countTrash('purge', 'expired', items.length, ctx.principal.tenantId);
  return {
    dryRun: false,
    filesPurged: items.length,
    bytesPurged: items.reduce((sum, item) => sum + item.bytes, 0),
    items,
  };
}

/** Counts and bytes of trashed files, optionally scoped to one tenant. */
export async function trashStats(
  rt: ServiceHandle,
  ctx: RequestContext,
  opts: { allTenants?: boolean } = {},
): Promise<TrashStatsReport> {
  const sql = await rt.db();
  const now = nowIso();
  const rows = opts.allTenants
    ? await sql.all<{
        tenant_id: string;
        bytes: number;
        purge_after: string | null;
      }>(
        `SELECT tenant_id, bytes, purge_after FROM files WHERE ${TRASHED_FILE_PREDICATE}`,
      )
    : await sql.all<{
        tenant_id: string;
        bytes: number;
        purge_after: string | null;
      }>(
        `SELECT tenant_id, bytes, purge_after FROM files
           WHERE tenant_id = ? AND ${TRASHED_FILE_PREDICATE}`,
        [ctx.principal.tenantId],
      );
  const byTenant = new Map<
    string,
    {
      tenantId: string;
      files: number;
      bytes: number;
      expiredFiles: number;
      expiredBytes: number;
    }
  >();
  for (const row of rows) {
    const current = byTenant.get(row.tenant_id) ?? {
      tenantId: row.tenant_id,
      files: 0,
      bytes: 0,
      expiredFiles: 0,
      expiredBytes: 0,
    };
    current.files += 1;
    current.bytes += row.bytes;
    if (row.purge_after && row.purge_after <= now) {
      current.expiredFiles += 1;
      current.expiredBytes += row.bytes;
    }
    byTenant.set(row.tenant_id, current);
  }
  const tenants = [...byTenant.values()].sort((a, b) =>
    a.tenantId.localeCompare(b.tenantId),
  );
  return {
    tenants,
    totalFiles: tenants.reduce((sum, item) => sum + item.files, 0),
    totalBytes: tenants.reduce((sum, item) => sum + item.bytes, 0),
  };
}

export async function trashMany(
  rt: ServiceHandle,
  fileIds: string[],
  ctx: RequestContext,
): Promise<BatchFileOpResult[]> {
  return rt.traced(
    ctx,
    'file.trash',
    { 'filevora.count': Array.isArray(fileIds) ? fileIds.length : 0 },
    () => {
      assertTrashRetentionDays(ctx.policy);
      assertExplicitTrashAllowed(ctx.policy);
      return rt.runBatchFileOp(fileIds, (fileId) => rt.trashFile(fileId, ctx));
    },
  );
}

export async function restoreMany(
  rt: ServiceHandle,
  fileIds: string[],
  ctx: RequestContext,
): Promise<BatchFileOpResult[]> {
  return rt.traced(
    ctx,
    'file.restore',
    { 'filevora.count': Array.isArray(fileIds) ? fileIds.length : 0 },
    () => {
      assertExplicitTrashAllowed(ctx.policy);
      assertTrashRetentionDays(ctx.policy);
      return rt.runBatchFileOp(fileIds, (fileId) =>
        rt.restoreFile(fileId, ctx),
      );
    },
  );
}

/**
 * Stop pending/running work for a just-trashed file. Uses cancelJob (and thus
 * stopRunner) for encode/transform jobs so active FFmpeg children are
 * signalled like an explicit host cancel. Describe jobs are removed without
 * cancelJob so a ready file is not marked failed. Marks interrupted work for
 * restore re-queue.
 */
export async function cancelJobsForTrashedFile(
  rt: ServiceHandle,
  row: FileRow,
  ctx: RequestContext,
): Promise<void> {
  const processingInterrupted =
    row.processing_state === 'queued' ||
    row.processing_state === 'processing' ||
    row.processing_state === 'retrying' ||
    row.processing_state === 'partially_ready';
  const describeInterrupted =
    Number(row.describe_requested) === 1 &&
    row.description_status === 'pending';
  const meta = safeMeta(row.metadata_json);
  // `hls` jobs from a reprocess or a transform have their own ids: find
  // them in the job table so trash stops their FFmpeg too.
  const hlsJobIds = (
    await (
      await rt.db()
    )
      .all<{ id: string }>(
        `SELECT id FROM filevora_jobs
           WHERE tenant_id = ? AND file_id = ? AND type = ? AND state IN ('queued', 'running')`,
        [row.tenant_id, row.id, HLS_JOB_TYPE],
      )
      .catch(() => [])
  ).map((job) => job.id);
  const encodeJobIds = [
    ...new Set(
      [
        `preset_${row.id}`,
        `inline_${row.id}`,
        meta.filevoraJobId,
        ...hlsJobIds,
      ].filter((id): id is string => Boolean(id)),
    ),
  ];
  const describeJobIds = [
    `describe_${row.id}`,
    `describe_ready_${row.id}`,
    `describe_manual_${row.id}`,
  ];
  // Classify from the live queue job — filevoraTransform stays in metadata after
  // a finished transform and must not block later preset re-queue on restore.
  let transformJobLive = false;
  if (processingInterrupted && meta.filevoraJobId) {
    const live = await readProcessingJob({
      env: rt.config.env,
      redisUrl: rt.config.queue.redisUrl,
      id: meta.filevoraJobId,
      scope: queueScope(rt.config),
    }).catch(() => undefined);
    if (live && live.data.fileId === row.id && live.data.type === 'transform') {
      transformJobLive = true;
    }
  }
  for (const jobId of encodeJobIds) {
    try {
      await rt.stopJob(jobId, ctx);
    } catch {
      await stopRunner(jobId).catch(() => undefined);
      await removeProcessingJob({
        env: rt.config.env,
        redisUrl: rt.config.queue.redisUrl,
        id: jobId,
        scope: queueScope(rt.config),
      }).catch(() => undefined);
    }
  }
  for (const jobId of describeJobIds) {
    await stopRunner(jobId).catch(() => undefined);
    await removeProcessingJob({
      env: rt.config.env,
      redisUrl: rt.config.queue.redisUrl,
      id: jobId,
      scope: queueScope(rt.config),
    }).catch(() => undefined);
  }
  if (!processingInterrupted && !describeInterrupted) return;
  // cancelJob may have set processing_state to failed; restore needs a clear
  // re-queue signal. Transform payloads lived on the cancelled job — leave
  // those queued for host re-trigger; presets re-queue automatically on restore.
  // 'describe' means only description was interrupted (do not re-run presets).
  const nextMeta = {
    ...meta,
    filevoraTrashInterrupted: processingInterrupted
      ? transformJobLive
        ? 'transform'
        : '1'
      : 'describe',
  };
  await (
    await rt.db()
  ).run(
    `UPDATE files SET processing_state = ?, metadata_json = ?, updated_at = ? WHERE id = ?`,
    [
      processingInterrupted ? 'queued' : row.processing_state,
      JSON.stringify(nextMeta),
      nowIso(),
      row.id,
    ],
  );
}

/**
 * Restore after trash stopped an `hls` job (upload, reprocess, or
 * transform): queue it again with the options it had, under a new id.
 * False when the file's newest processing job was not `hls`.
 */
export async function resumeHlsAfterRestore(
  rt: ServiceHandle,
  row: FileRow,
  ctx: RequestContext,
): Promise<boolean> {
  const sql = await rt.db();
  const { FILE_STATE_JOB_TYPES } = await import('../jobs/store.js');
  const types = [...FILE_STATE_JOB_TYPES];
  const last = await sql.get<{ type: string; descriptor_json: string }>(
    `SELECT type, descriptor_json FROM filevora_jobs
       WHERE tenant_id = ? AND file_id = ? AND type IN (${types.map(() => '?').join(', ')})
       ORDER BY queued_at DESC, id DESC
       LIMIT 1`,
    [row.tenant_id, row.id, ...types],
  );
  if (!last || last.type !== HLS_JOB_TYPE) return false;
  let payload: Record<string, unknown>;
  try {
    const descriptor = JSON.parse(last.descriptor_json) as Record<
      string,
      unknown
    >;
    const { recipeId, options } = hlsJobOptions(
      descriptor,
      row.preset,
      rt.config.presets,
    );
    payload = hlsJobPayload({
      preset: recipeId,
      hls: options,
      // The interrupted job's own choice (a transform forces a new package).
      onlyFailed: descriptor.onlyFailed !== false,
    });
  } catch {
    return false;
  }
  await rt.dispatchMarkedQueued({
    id:
      rt.config.processing.mode === 'sync'
        ? `inline_${row.id}`
        : createId('job'),
    fileId: row.id,
    tenantId: ctx.principal.tenantId,
    type: HLS_JOB_TYPE,
    payload,
    maxAttempts: rt.config.queue.maxAttempts,
    requestedBy: ctx.principal.id,
  });
  return true;
}

/**
 * After restore: clear the trash-interrupt flag and re-queue preset/describe
 * work when trash stopped an in-flight job. Transform interrupts stay queued
 * for the host to re-trigger (job payload was cancelled with the queue job).
 */
export async function resumeProcessingAfterRestore(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
): Promise<void> {
  const sql = await rt.db();
  const row = await sql.get<FileRow>(
    `SELECT * FROM files WHERE id = ? AND tenant_id = ? AND ${LIVE_FILE_PREDICATE}`,
    [fileId, ctx.principal.tenantId],
  );
  if (!row) return;
  const meta = safeMeta(row.metadata_json);
  const interrupted = meta.filevoraTrashInterrupted;
  if (!interrupted) return;
  if (interrupted === '1') {
    const needsProcessing =
      row.processing_state === 'queued' ||
      row.processing_state === 'processing' ||
      row.processing_state === 'retrying' ||
      row.processing_state === 'partially_ready' ||
      row.processing_state === 'failed';
    if (needsProcessing && (await rt.resumeHlsAfterRestore(row, ctx))) {
      // The interrupted work was an `hls` job: it runs again as one.
    } else if (needsProcessing) {
      const mime = row.detected_mime || row.declared_mime || '';
      const queued = await rt.enqueuePreset(fileId, mime, ctx);
      if (!queued) {
        await sql.run(
          `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ? AND processing_state IN ('queued', 'failed')`,
          [nowIso(), fileId],
        );
      }
    }
  }
  // Transform interrupts stay queued for the host to re-trigger; describe still resumes.
  // 'describe' skips preset re-queue (processing was not interrupted by trash).
  if (
    Number(row.describe_requested) === 1 &&
    row.description_status === 'pending'
  ) {
    await rt.finishDescribe(fileId, {
      retrigger: true,
      requestedBy: ctx.principal.id,
    });
  }
  // Clear after successful re-queue attempts so a failed enqueuePreset keeps the
  // flag for a later restore retry. finishDescribe never throws.
  const latest = await sql.get<FileRow>('SELECT * FROM files WHERE id = ?', [
    fileId,
  ]);
  if (latest) {
    const nextMeta = safeMeta(latest.metadata_json);
    if (nextMeta.filevoraTrashInterrupted) {
      delete nextMeta.filevoraTrashInterrupted;
      await sql.run(
        `UPDATE files SET metadata_json = ?, updated_at = ? WHERE id = ?`,
        [JSON.stringify(nextMeta), nowIso(), fileId],
      );
    }
  }
}
