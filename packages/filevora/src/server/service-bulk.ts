import type {
  ArchiveCreateInput,
  ArchiveGrant,
  ArchiveStatusReport,
  BatchFileOpResult,
  BulkInput,
  BulkJobRef,
  BulkResult,
  FileOperation,
} from '../types/index.js';
import type { RequestContext } from './request-context.js';
import type { ServiceHandle } from './service-runtime.js';
import { ARCHIVE_JOB_TYPE } from '../archive/async.js';
import {
  BULK_BODY_HASH_KEY,
  bulkRequestBodyHash,
  readBulkBodyHash,
} from '../bulk/idempotency.js';
import { BULK_JOB_TYPE, newBulkJobId } from '../bulk/async.js';
import { assertArchiveOperationAuthorized } from '../archive/authorize.js';
import {
  assertBulkAtomicAllowed,
  assertPurgeConfirm,
  BULK_SYNC_TIME_BUDGET_MS,
  BulkSyncDeadlineError,
  parseBulkParams,
  runBulkSync,
  selectionMeta,
} from '../bulk/engine.js';
import {
  assertBulkRequestAuthorized,
  deniedBulkItems,
} from '../bulk/authorize.js';
import {
  bulkLifecycleSummary,
  emitBulkCompleted,
  emitBulkStarted,
} from '../bulk/events.js';
import {
  bulkRunStateFromResult,
  findBulkRunByIdempotencyKey,
  getBulkRunRow,
  insertBulkRun,
  linkBulkRunJob,
  updateBulkRunReport,
} from '../bulk/store.js';
import { createId, nowIso } from '../ids.js';
import { fail, isFileSdkError } from '../errors/error.js';
import {
  getArchiveRow,
  parseArchiveItems,
  parseArchiveSkipped,
  updateArchiveRow,
} from '../archive/store.js';
import { mintArchiveGrant } from '../archive/mint.js';
import {
  openArchiveZipStream,
  type OpenedArchiveStream,
} from '../archive/stream.js';
import { preparedArchiveObjectKey } from '../archive/prepare-key.js';
import {
  recordArchiveStreamMetrics,
  recordBulkRunMetrics,
} from '../telemetry/bulk-archive.js';
import { resolveBulkSelection } from '../bulk/selection.js';
import { signPreparedArchiveDownload } from '../archive/prepared-url.js';

export async function bulk(
  rt: ServiceHandle,
  input: BulkInput,
  ctx: RequestContext,
): Promise<BulkResult | BulkJobRef> {
  const bulkOp = `bulk.${input.operation}` as FileOperation;
  return rt.traced(
    ctx,
    bulkOp,
    () => ({}),
    () => rt.runBulk(input, ctx),
  );
}

export async function getBulk(
  rt: ServiceHandle,
  bulkId: string,
  ctx: RequestContext,
): Promise<BulkResult> {
  return rt.traced(ctx, 'bulk.read', { 'filevora.count': 1 }, async () => {
    const sql = await rt.db();
    const row = await getBulkRunRow(sql, bulkId, ctx.principal.tenantId);
    if (!row) throw fail('NOT_FOUND', { message: 'Bulk run not found.' });
    if (!row.report_json) {
      return {
        bulkId: row.id,
        operation: row.operation,
        mode: row.mode === 'async' ? 'async' : 'sync',
        state: row.state,
        total: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
        items: [],
        startedAt: row.created_at,
      };
    }
    const report = JSON.parse(row.report_json) as BulkResult;
    return { ...report, bulkId: row.id, operation: row.operation };
  });
}

export async function createArchive(
  rt: ServiceHandle,
  input: ArchiveCreateInput & { baseUrl?: string },
  ctx: RequestContext,
): Promise<ArchiveGrant> {
  return rt.traced(ctx, 'archive.create', {}, async () => {
    const baseUrl =
      input.baseUrl ?? rt.config.publicBaseUrl ?? 'http://127.0.0.1';
    const sql = await rt.db();
    return mintArchiveGrant({
      config: rt.config,
      sql,
      ctx,
      body: input,
      listIds: (query) => rt.listFileIds(query, ctx),
      signingSecret: rt.signingKeys()[0] ?? '',
      baseUrl,
      dispatchPrepareJob: async ({ archiveId, jobId }) => {
        await rt.dispatchJob({
          id: jobId,
          fileId: archiveId,
          tenantId: ctx.principal.tenantId,
          type: ARCHIVE_JOB_TYPE,
          payload: {
            schemaVersion: 1,
            archiveId,
            principal: ctx.principal,
          },
          maxAttempts: rt.config.queue.maxAttempts,
          requestedBy: ctx.principal.id,
        });
      },
      preparedGrantUrl: async (archiveId) => {
        const row = await getArchiveRow(sql, archiveId, ctx.principal.tenantId);
        if (row?.status !== 'ready' || !row.prepared_key) return undefined;
        const storage = await rt.driver();
        const signed = await signPreparedArchiveDownload({
          config: rt.config,
          storage,
          row,
          expiresInSeconds: input.expiresInSeconds,
        });
        return signed.url;
      },
    });
  });
}

export async function getArchive(
  rt: ServiceHandle,
  archiveId: string,
  ctx: RequestContext,
): Promise<ArchiveStatusReport> {
  return rt.traced(ctx, 'archive.read', { 'filevora.count': 1 }, async () => {
    await assertArchiveOperationAuthorized(ctx, 'archive.read');
    const sql = await rt.db();
    const row = await getArchiveRow(sql, archiveId, ctx.principal.tenantId);
    if (!row) throw fail('NOT_FOUND', { message: 'Archive not found.' });
    const items = parseArchiveItems(row.items_json);
    const report: ArchiveStatusReport = {
      archiveId: row.id,
      status: row.status,
      mode: row.mode,
      filename: row.filename,
      fileCount: items.length,
      totalBytes: row.total_bytes,
      skipped: parseArchiveSkipped(row.skipped_json),
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    };
    if (row.mode === 'prepared' && row.status === 'ready' && row.prepared_key) {
      const storage = await rt.driver();
      const signed = await signPreparedArchiveDownload({
        config: rt.config,
        storage,
        row,
      });
      report.url = signed.url;
    }
    return report;
  });
}

export async function cancelArchive(
  rt: ServiceHandle,
  archiveId: string,
  ctx: RequestContext,
): Promise<ArchiveStatusReport> {
  return rt.traced(ctx, 'archive.cancel', { 'filevora.count': 1 }, async () => {
    await assertArchiveOperationAuthorized(ctx, 'archive.cancel');
    const sql = await rt.db();
    const row = await getArchiveRow(sql, archiveId, ctx.principal.tenantId);
    if (!row) throw fail('NOT_FOUND', { message: 'Archive not found.' });
    if (row.status === 'cancelled' || row.status === 'expired') {
      return rt.getArchive(archiveId, ctx);
    }
    if (row.status !== 'preparing' && row.status !== 'ready') {
      throw fail('INVALID_CONFIG', {
        message: 'Only preparing or ready archives can be cancelled.',
      });
    }
    const jobs = await sql.all<{ id: string }>(
      `SELECT id FROM filevora_jobs
         WHERE file_id = ? AND type = ? AND state IN ('queued', 'running')
         ORDER BY queued_at DESC`,
      [archiveId, ARCHIVE_JOB_TYPE],
    );
    for (const job of jobs) {
      await rt.stopJob(job.id, ctx).catch(() => undefined);
    }
    const storage = await rt.driver();
    if (row.prepared_key) {
      await storage.deleteObject(row.prepared_key).catch(() => undefined);
    } else if (row.mode === 'prepared') {
      await storage
        .deleteObject(preparedArchiveObjectKey(row.tenant_id, row.id))
        .catch(() => undefined);
    }
    await updateArchiveRow(sql, archiveId, {
      status: 'cancelled',
      preparedKey: null,
    });
    return rt.getArchive(archiveId, ctx);
  });
}

export async function openArchiveStream(
  rt: ServiceHandle,
  token: string,
  options: { signal?: AbortSignal } = {},
): Promise<OpenedArchiveStream> {
  const sql = await rt.db();
  const storage = await rt.driver();
  const tel = rt.tel;
  const startedAt = Date.now();
  return tel.span('filevora.archive.stream', {}, async (span) => {
    const opened = await openArchiveZipStream({
      token,
      signingSecrets: rt.signingKeys(),
      sql,
      storage,
      limiter: rt.archiveLimiter(),
      principalFromRow: (tenantId, principalId) => ({
        principal: { id: principalId, tenantId },
      }),
      touchFileAccess: (fileId) => rt.touchAccess(fileId),
      placeholdersEnabled: rt.config.placeholders.enabled,
      signal: options.signal,
    });
    span.set({
      'filevora.count': opened.fileCount,
      'filevora.bytes': opened.contentLength,
      'filevora.tenant.id': opened.tenantId,
    });
    const finish = (outcome: string) => {
      recordArchiveStreamMetrics(tel, {
        fileCount: opened.fileCount,
        bytes: opened.contentLength,
        durationSeconds: Math.max(0, Date.now() - startedAt) / 1000,
        outcome,
        tenantId: opened.tenantId,
      });
      span.set({ 'filevora.outcome': outcome });
    };
    opened.stream.once('close', () => finish('success'));
    opened.stream.once('error', () => finish('error'));
    return opened;
  });
}

export async function runBulk(
  rt: ServiceHandle,
  input: BulkInput,
  ctx: RequestContext,
): Promise<BulkResult | BulkJobRef> {
  assertPurgeConfirm(input);
  assertBulkAtomicAllowed(input.operation, input.atomic === true);
  const bodyHash = bulkRequestBodyHash(input, ctx.principal.id);
  const sql = await rt.db();
  if (input.idempotencyKey) {
    const prior = await findBulkRunByIdempotencyKey(
      sql,
      ctx.principal.tenantId,
      input.idempotencyKey,
    );
    if (prior) {
      const storedHash = readBulkBodyHash(prior.params_json);
      if (storedHash !== bodyHash) {
        throw fail('IDEMPOTENCY_CONFLICT');
      }
      if (prior.mode === 'async') {
        if (prior.job_id) {
          return { bulkId: prior.id, jobId: prior.job_id };
        }
        if (prior.report_json) {
          return JSON.parse(prior.report_json) as BulkResult;
        }
        return {
          bulkId: prior.id,
          jobId: prior.job_id ?? '',
        };
      }
      if (prior.report_json) {
        return JSON.parse(prior.report_json) as BulkResult;
      }
    }
  }
  const selection = await resolveBulkSelection(input, {
    config: rt.config,
    listIds: (query) => rt.listFileIds(query, ctx),
  });
  const mode = input.mode ?? 'auto';
  const useAsync =
    mode === 'async' ||
    (mode !== 'sync' && selection.fileIds.length > rt.config.bulk.maxSyncItems);
  if (input.atomic === true && useAsync) {
    throw fail('INVALID_CONFIG', {
      message: 'atomic bulk mode is not supported for async execution.',
    });
  }
  await assertBulkRequestAuthorized(ctx, input.operation);
  const deniedFileIds = await deniedBulkItems(
    rt,
    ctx,
    input.operation,
    selection.fileIds,
  );
  if (useAsync) {
    return rt.startBulkAsync(input, ctx, selection, deniedFileIds, bodyHash);
  }
  return rt.bulkSyncPage(input, ctx, selection, deniedFileIds, bodyHash);
}

export async function bulkSyncPage(
  rt: ServiceHandle,
  input: BulkInput,
  ctx: RequestContext,
  selection: Awaited<ReturnType<typeof resolveBulkSelection>>,
  deniedFileIds: ReadonlySet<string>,
  bodyHash: string,
): Promise<BulkResult | BulkJobRef> {
  const bulkId = createId('blk');
  const startedAt = selection.snapshotAt;
  const params = parseBulkParams(input);
  const sql = await rt.db();
  const now = nowIso();
  await insertBulkRun(sql, {
    id: bulkId,
    tenantId: ctx.principal.tenantId,
    principalId: ctx.principal.id,
    operation: input.operation,
    mode: 'sync',
    state: 'running',
    selectionJson: selectionMeta(selection),
    paramsJson: JSON.stringify(
      rt.bulkParamsJson(input, params, {
        bodyHash,
        deniedFileIds,
      }),
    ),
    idempotencyKey: input.idempotencyKey ?? null,
    createdAt: now,
    updatedAt: now,
  });
  await emitBulkStarted({
    sql,
    config: rt.config,
    tenantId: ctx.principal.tenantId,
    actor: ctx.principal.id,
    bulkId,
    operation: input.operation,
    mode: 'sync',
    total: selection.fileIds.length,
  });
  const bulkCtx: RequestContext = { ...ctx, bulkId };
  const runStarted = Date.now();
  const syncPlan = {
    bulkId,
    operation: input.operation,
    fileIds: selection.fileIds,
    params,
    atomic: input.atomic === true,
    startedAt,
    deniedFileIds,
    ...(input.atomic === true
      ? {}
      : { deadlineAt: Date.now() + BULK_SYNC_TIME_BUDGET_MS }),
  };
  const runSync = async () =>
    rt.tel.span(
      'filevora.bulk',
      {
        'filevora.bulk.operation': input.operation,
        'filevora.bulk.mode': 'sync',
        'filevora.count': selection.fileIds.length,
        'filevora.tenant.id': ctx.principal.tenantId,
      },
      async (span) => {
        const out =
          input.atomic === true
            ? await sql.transaction(() =>
                runBulkSync(rt, bulkCtx, syncPlan, rt.config),
              )
            : await runBulkSync(rt, bulkCtx, syncPlan, rt.config);
        span.set({
          'filevora.outcome':
            out.failed > 0 && out.succeeded === 0 ? 'error' : 'success',
        });
        return out;
      },
    );
  let result: BulkResult;
  try {
    result = await runSync();
  } catch (error) {
    if (error instanceof BulkSyncDeadlineError) {
      const jobId = newBulkJobId();
      const partialItems = error.partial;
      const partialReport: BulkResult = {
        bulkId,
        operation: input.operation,
        mode: 'async',
        state: 'running',
        total: selection.fileIds.length,
        succeeded: partialItems.filter((row) => row.ok).length,
        failed: partialItems.filter((row) => !row.ok).length,
        skipped: partialItems.filter((row) => row.ok && row.changed === false)
          .length,
        items: partialItems,
        startedAt,
        finishedAt: undefined,
      };
      await sql.run(
        `UPDATE filevora_bulk_runs SET mode = ?, state = ?, report_json = ?, job_id = ?, updated_at = ? WHERE id = ?`,
        [
          'async',
          'pending',
          JSON.stringify(partialReport),
          jobId,
          nowIso(),
          bulkId,
        ],
      );
      const deniedList =
        deniedFileIds.size > 0 ? [...deniedFileIds] : undefined;
      await rt.dispatchJob({
        id: jobId,
        fileId: bulkId,
        tenantId: ctx.principal.tenantId,
        type: BULK_JOB_TYPE,
        payload: {
          schemaVersion: 1,
          bulkId,
          principal: ctx.principal,
          ...(deniedList ? { deniedFileIds: deniedList } : {}),
        },
        maxAttempts: rt.config.queue.maxAttempts,
        requestedBy: ctx.principal.id,
      });
      return { bulkId, jobId };
    }
    throw error;
  }
  recordBulkRunMetrics(rt.tel, {
    operation: input.operation,
    mode: 'sync',
    outcome: result.failed > 0 && result.succeeded === 0 ? 'error' : 'success',
    items: selection.fileIds.length,
    durationSeconds: Math.max(0, Date.now() - runStarted) / 1000,
    tenantId: ctx.principal.tenantId,
  });
  await updateBulkRunReport(sql, bulkId, {
    state: bulkRunStateFromResult(result),
    reportJson: JSON.stringify(result),
    finishedAt: result.finishedAt ?? nowIso(),
  });
  await emitBulkCompleted({
    sql,
    config: rt.config,
    tenantId: ctx.principal.tenantId,
    actor: ctx.principal.id,
    summary: bulkLifecycleSummary(result),
  });
  return result;
}

export function bulkParamsJson(
  rt: ServiceHandle,
  input: BulkInput,
  params: Record<string, unknown>,
  extras: {
    bodyHash: string;
    deniedFileIds?: ReadonlySet<string>;
  },
): Record<string, unknown> {
  return {
    ...params,
    ...(input.atomic === true ? { atomic: true } : {}),
    [BULK_BODY_HASH_KEY]: extras.bodyHash,
    ...(extras.deniedFileIds && extras.deniedFileIds.size > 0
      ? { _deniedFileIds: [...extras.deniedFileIds] }
      : {}),
  };
}

export async function startBulkAsync(
  rt: ServiceHandle,
  input: BulkInput,
  ctx: RequestContext,
  selection: Awaited<ReturnType<typeof resolveBulkSelection>>,
  deniedFileIds: ReadonlySet<string>,
  bodyHash: string,
): Promise<BulkJobRef> {
  const bulkId = createId('blk');
  const jobId = newBulkJobId();
  const params = parseBulkParams(input);
  const sql = await rt.db();
  const now = nowIso();
  await insertBulkRun(sql, {
    id: bulkId,
    tenantId: ctx.principal.tenantId,
    principalId: ctx.principal.id,
    operation: input.operation,
    mode: 'async',
    state: 'pending',
    selectionJson: selectionMeta(selection),
    paramsJson: JSON.stringify(
      rt.bulkParamsJson(input, params, { bodyHash, deniedFileIds }),
    ),
    idempotencyKey: input.idempotencyKey ?? null,
    createdAt: now,
    updatedAt: now,
  });
  await linkBulkRunJob(sql, bulkId, jobId);
  const deniedList = deniedFileIds.size > 0 ? [...deniedFileIds] : undefined;
  await rt.dispatchJob({
    id: jobId,
    fileId: bulkId,
    tenantId: ctx.principal.tenantId,
    type: BULK_JOB_TYPE,
    payload: {
      schemaVersion: 1,
      bulkId,
      principal: ctx.principal,
      ...(deniedList ? { deniedFileIds: deniedList } : {}),
    },
    maxAttempts: rt.config.queue.maxAttempts,
    requestedBy: ctx.principal.id,
  });
  return { bulkId, jobId };
}

export async function runBatchFileOp(
  rt: ServiceHandle,
  fileIds: string[],
  op: (fileId: string) => Promise<unknown>,
): Promise<BatchFileOpResult[]> {
  const ids = Array.isArray(fileIds) ? fileIds : [];
  const max = rt.config.defaults.maxFilesPerBatch;
  if (ids.length > max) {
    throw fail('INVALID_CONFIG', {
      message: `At most ${max} file ids are allowed per batch (FILEVORA_MAX_FILES_PER_BATCH).`,
      context: { maxFilesPerBatch: max, received: ids.length },
    });
  }
  const results: BatchFileOpResult[] = [];
  for (const fileId of ids) {
    if (typeof fileId !== 'string' || !fileId) {
      results.push({
        fileId: String(fileId ?? ''),
        ok: false,
        errorCode: 'INVALID_CONFIG',
      });
      continue;
    }
    try {
      await op(fileId);
      results.push({ fileId, ok: true });
    } catch (error) {
      results.push({
        fileId,
        ok: false,
        errorCode: isFileSdkError(error)
          ? String(error.code)
          : 'INVALID_CONFIG',
      });
    }
  }
  return results;
}
