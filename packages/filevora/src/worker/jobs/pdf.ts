import type { ResolvedConfig } from '../../config/load.js';
import { fail } from '../../errors/error.js';
import { assetObjectKey, nowIso, sha256 } from '../../ids.js';
import type { Sql } from '../../metadata/sqlite.js';
import { mergePdfBuffers, splitPdfBuffer } from '../../processors/pdf-tools.js';
import { assertQuotaLimits, quotaFromJobPayload } from '../../server/quota.js';
import { openStorage, readAll } from '../../storage/stage.js';
import { commitTerminal, notifyTerminal } from '../job-terminal.js';
import { ensureDescription, fileIsTrashed } from '../job-state.js';
import type { RunnableJob } from '../job-types.js';

type Storage = Awaited<ReturnType<typeof openStorage>>;

export async function runPdfMergeJob(
  sql: Sql,
  storage: Storage,
  config: ResolvedConfig,
  job: RunnableJob,
): Promise<Record<string, unknown>> {
  const data = job.data;
  const jobId = job.id;
  const sourceIds = Array.isArray(data.payload.sourceIds)
    ? data.payload.sourceIds.filter(
        (item): item is string => typeof item === 'string',
      )
    : [];
  const parts: Uint8Array[] = [];
  for (const sourceId of sourceIds) {
    const source = await sql.get<{
      tenant_id: string;
      original_object_key: string | null;
    }>('SELECT tenant_id, original_object_key FROM files WHERE id = ?', [
      sourceId,
    ]);
    if (!source?.original_object_key || source.tenant_id !== data.tenantId) {
      throw fail('NOT_FOUND');
    }
    parts.push(
      Buffer.from(
        await readAll(await storage.getObject(source.original_object_key)),
      ),
    );
  }
  const merged = await mergePdfBuffers(parts);
  if (await fileIsTrashed(sql, data.fileId)) {
    return { skipped: true, reason: 'trashed' };
  }
  const key = assetObjectKey(data.tenantId, data.fileId, 'original', 'pdf');
  await storage.putObject({
    key,
    body: merged,
    contentType: 'application/pdf',
  });
  const mergeQuota = quotaFromJobPayload(
    data.payload,
    config.defaults.tenantQuotaBytes,
  );
  const mergeOwner =
    typeof data.payload.ownerId === 'string'
      ? data.payload.ownerId
      : data.tenantId;
  await sql.transaction(async () => {
    await assertQuotaLimits(sql, mergeQuota, {
      tenantId: data.tenantId,
      ownerId: mergeOwner,
      incomingBytes: merged.byteLength,
      excludeFileId: data.fileId,
    });
    await sql.run(
      `UPDATE files SET bytes = ?, checksum = ?, original_object_key = ?, upload_state = 'verified', processing_state = 'ready', updated_at = ? WHERE id = ? AND trashed_at IS NULL`,
      [merged.byteLength, sha256(merged), key, nowIso(), data.fileId],
    );
  });
  if (await fileIsTrashed(sql, data.fileId)) {
    return { skipped: true, reason: 'trashed' };
  }
  await ensureDescription(sql, storage, config, data.fileId);
  await notifyTerminal(sql, config, data, 'processing.completed', jobId);
  return { assetId: data.fileId, processingState: 'ready' };
}

export async function runPdfSplitJob(
  sql: Sql,
  storage: Storage,
  config: ResolvedConfig,
  job: RunnableJob,
): Promise<Record<string, unknown>> {
  const data = job.data;
  const jobId = job.id;
  const source = await sql.get<{
    tenant_id: string;
    original_object_key: string | null;
  }>('SELECT tenant_id, original_object_key FROM files WHERE id = ?', [
    data.fileId,
  ]);
  if (!source?.original_object_key || source.tenant_id !== data.tenantId) {
    throw fail('NOT_FOUND');
  }
  const outputs = Array.isArray(data.payload.outputs)
    ? data.payload.outputs
    : [];
  const ranges = outputs.map((item) => {
    const record = item as { pages?: unknown };
    return Array.isArray(record.pages)
      ? record.pages.filter((page): page is number => typeof page === 'number')
      : [];
  });
  const pieces = await splitPdfBuffer(
    Buffer.from(
      await readAll(await storage.getObject(source.original_object_key)),
    ),
    ranges,
  );
  if (await fileIsTrashed(sql, data.fileId)) {
    return { skipped: true, reason: 'trashed' };
  }
  const splitQuota = quotaFromJobPayload(
    data.payload,
    config.defaults.tenantQuotaBytes,
  );
  const splitOwner =
    typeof data.payload.ownerId === 'string'
      ? data.payload.ownerId
      : data.tenantId;
  for (let index = 0; index < pieces.length; index += 1) {
    const piece = pieces[index];
    const target = outputs[index] as { assetId?: string } | undefined;
    if (!piece || !target?.assetId) continue;
    const key = assetObjectKey(
      data.tenantId,
      target.assetId,
      'original',
      'pdf',
    );
    await storage.putObject({
      key,
      body: piece,
      contentType: 'application/pdf',
    });
    await sql.transaction(async () => {
      await assertQuotaLimits(sql, splitQuota, {
        tenantId: data.tenantId,
        ownerId: splitOwner,
        incomingBytes: piece.byteLength,
        excludeFileId: target.assetId,
      });
      await sql.run(
        `UPDATE files SET bytes = ?, checksum = ?, original_object_key = ?, upload_state = 'verified', processing_state = 'ready', updated_at = ? WHERE id = ? AND tenant_id = ?`,
        [
          piece.byteLength,
          sha256(piece),
          key,
          nowIso(),
          target.assetId,
          data.tenantId,
        ],
      );
    });
    await ensureDescription(sql, storage, config, target.assetId);
  }
  if (await fileIsTrashed(sql, data.fileId)) {
    return { skipped: true, reason: 'trashed' };
  }
  await commitTerminal(sql, config, data, 'processing.completed', jobId, {
    fileUpdate: async () => {
      await sql.run(
        `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ? AND trashed_at IS NULL`,
        [nowIso(), data.fileId],
      );
    },
  });
  return { assetIds: outputs, processingState: 'ready' };
}
