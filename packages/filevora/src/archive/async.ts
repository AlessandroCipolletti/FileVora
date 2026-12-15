import type { ResolvedConfig } from '../config/load.js';
import { fail } from '../errors/error.js';
import { createId } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import type { Principal } from '../types/index.js';
import type { StorageDriver } from '../types/index.js';
import { preparedArchiveObjectKey } from './prepare-key.js';
import { buildPreparedArchiveZip } from './prepare-zip.js';
import { uploadPreparedArchiveZip } from './prepared-upload.js';
import { getArchiveRow, parseArchiveItems, updateArchiveRow } from './store.js';

export const ARCHIVE_JOB_TYPE = 'archive';

export interface ArchiveJobPayload {
  schemaVersion: 1;
  archiveId: string;
  principal: Principal;
}

export type RunArchiveJobFn = (
  config: ResolvedConfig,
  sql: Sql,
  jobId: string | undefined,
  payload: ArchiveJobPayload,
) => Promise<Record<string, unknown>>;

async function jobCancelled(sql: Sql, jobId: string): Promise<boolean> {
  const row = await sql.get<{ state: string }>(
    'SELECT state FROM filevora_jobs WHERE id = ?',
    [jobId],
  );
  return row?.state === 'cancelled';
}

async function archiveCancelled(sql: Sql, archiveId: string): Promise<boolean> {
  const row = await getArchiveRow(sql, archiveId);
  return row?.status === 'cancelled';
}

export async function executeArchivePrepareJob(input: {
  config: ResolvedConfig;
  sql: Sql;
  storage: StorageDriver;
  jobId: string | undefined;
  payload: ArchiveJobPayload;
}): Promise<Record<string, unknown>> {
  const row = await getArchiveRow(
    input.sql,
    input.payload.archiveId,
    input.payload.principal.tenantId,
  );
  if (!row) {
    throw fail('NOT_FOUND', { message: 'Archive not found.' });
  }
  if (row.mode !== 'prepared') {
    return { archiveId: row.id, skipped: true, reason: 'not-prepared' };
  }
  if (row.status === 'ready') {
    return { archiveId: row.id, ready: true };
  }
  if (row.status === 'cancelled' || row.status === 'expired') {
    return { archiveId: row.id, cancelled: true };
  }
  if (row.status === 'failed') {
    return { archiveId: row.id, failed: true };
  }
  if (
    input.jobId &&
    ((await jobCancelled(input.sql, input.jobId)) ||
      (await archiveCancelled(input.sql, row.id)))
  ) {
    const { touchJobRow } = await import('../jobs/store.js');
    if (input.jobId)
      await touchJobRow(input.sql, input.jobId, { state: 'cancelled' });
    return { archiveId: row.id, cancelled: true };
  }

  const objectKey = preparedArchiveObjectKey(row.tenant_id, row.id);
  const { stream, contentLength, abort } = buildPreparedArchiveZip({
    storage: input.storage,
    row,
  });
  try {
    await uploadPreparedArchiveZip({
      storage: input.storage,
      key: objectKey,
      contentLength,
      stream,
    });
  } catch (error) {
    abort(error instanceof Error ? error : new Error(String(error)));
    await updateArchiveRow(input.sql, row.id, { status: 'failed' });
    await input.storage.deleteObject(objectKey).catch(() => undefined);
    throw error;
  }

  if (
    input.jobId &&
    ((await jobCancelled(input.sql, input.jobId)) ||
      (await archiveCancelled(input.sql, row.id)))
  ) {
    await input.storage.deleteObject(objectKey).catch(() => undefined);
    await updateArchiveRow(input.sql, row.id, {
      status: 'cancelled',
      preparedKey: null,
    });
    const { touchJobRow } = await import('../jobs/store.js');
    await touchJobRow(input.sql, input.jobId, { state: 'cancelled' });
    return { archiveId: row.id, cancelled: true };
  }

  await updateArchiveRow(input.sql, row.id, {
    status: 'ready',
    preparedKey: objectKey,
  });

  const { recordSystemEvent } = await import('../webhooks/notify.js');
  await recordSystemEvent(input.sql, input.config, {
    tenantId: row.tenant_id,
    fileId: null,
    type: 'archive.prepared',
    actor: row.principal_id,
    payload: {
      archiveId: row.id,
      mode: 'prepared',
      fileCount: parseArchiveItems(row.items_json).length,
      totalBytes: row.total_bytes,
      filename: row.filename,
    },
  }).catch(() => undefined);

  const { touchJobRow } = await import('../jobs/store.js');
  if (input.jobId)
    await touchJobRow(input.sql, input.jobId, { state: 'succeeded' });
  return {
    archiveId: row.id,
    ready: true,
    bytes: contentLength,
    preparedKey: objectKey,
  };
}

export function newArchiveJobId(): string {
  return createId('job');
}
