import type {
  FileRow,
  TransformLaunch,
  TransformRequest,
} from './service-model.js';
import type { RequestContext } from './request-context.js';
import type { ServiceHandle } from './service-runtime.js';
import type { Sql } from '../metadata/sqlite.js';
import { HLS_JOB_TYPE, hlsJobPayload, hlsPresetOptions } from '../hls/job.js';
import { assertTransformFits } from '../transform/schema.js';
import { assetObjectKey, createId, nowIso, sha256 } from '../ids.js';
import { displayNameForInsert } from './folder-name.js';
import { expandTransform, HLS_TRANSFORM_PRESET } from '../presets/expand.js';
import { fail } from '../errors/error.js';
import { isHlsOnlyPreset, publishesHls } from '../presets/catalog.js';
import {
  isRecord,
  safeMeta,
  telemetryKind,
  webhookRequest,
  withoutWebhook,
} from './service-helpers.js';
import { measureOriginal } from '../transform/apply.js';
import {
  normalizeCsv,
  normalizeXlsx,
  readPdf,
} from '../processors/normalize.js';
import { queueScope, removeProcessingJob } from '../queue/processing-queue.js';
import { quotaJobFields } from './quota.js';
import { readAll } from '../storage/stage.js';
import { renderPdfFirstPage } from '../processors/pdf-preview.js';
import { sniffMime } from '../mime.js';

/**
 * Merge PDF assets into one new PDF. The sources stay in place.
 * `parentId` uses the same folder gate as other asset inserts.
 */
export async function mergePdfs(
  rt: ServiceHandle,
  assetIds: string[],
  ctx: RequestContext,
  describe?: boolean,
  parentId?: string | null,
): Promise<{ fileId: string; jobId: string; sourceFileIds: string[] }> {
  return rt.traced(
    ctx,
    'process.request',
    () => ({
      'filevora.count': Array.isArray(assetIds) ? assetIds.length : undefined,
    }),
    () => rt.queuePdfMerge(assetIds, ctx, describe, parentId),
  );
}

export async function queuePdfMerge(
  rt: ServiceHandle,
  assetIds: string[],
  ctx: RequestContext,
  describe?: boolean,
  parentId?: string | null,
): Promise<{ fileId: string; jobId: string; sourceFileIds: string[] }> {
  if (assetIds.length < 2 || assetIds.length > 20) {
    throw fail('TRANSFORM_REJECTED', {
      message: 'Merge needs between 2 and 20 PDF files.',
      context: {
        field: 'fileIds',
        reason: 'Merge needs between 2 and 20 PDF assets.',
        detectedType: 'application/pdf',
        validOperations: ['pdf.text', 'pdf.pages', 'pdf.removePages'],
      },
    });
  }
  let estimateBytes = 0;
  for (const assetId of assetIds) {
    const record = await rt.readFile(assetId, ctx);
    if (record.detectedMime !== 'application/pdf') {
      throw fail('TRANSFORM_REJECTED', {
        message: `File ${assetId} is not a PDF.`,
        context: {
          field: 'fileIds',
          reason: `File ${assetId} is ${record.detectedMime ?? 'unknown'}.`,
          detectedType: record.detectedMime,
          validOperations: ['pdf.text', 'pdf.pages', 'pdf.removePages'],
        },
      });
    }
    estimateBytes += record.bytes;
  }
  const assetId = createId('file');
  const jobId =
    rt.config.processing.mode === 'sync'
      ? `inline_${assetId}`
      : createId('job');
  const quota = quotaJobFields(rt.resolvedQuota(ctx));
  await rt.insertQueuedPdf(assetId, 'merged.pdf', ctx, estimateBytes, {
    parentId,
  });
  await rt.bumpUsageCache(ctx.principal.tenantId);
  if (rt.wantsDescribe(ctx, describe)) await rt.markDescribe(assetId);
  await rt.dispatchJob({
    id: jobId,
    fileId: assetId,
    tenantId: ctx.principal.tenantId,
    type: 'pdf.merge',
    payload: {
      schemaVersion: 1,
      sourceIds: assetIds,
      quota,
      ownerId: rt.quotaOwnerId(ctx),
    },
    maxAttempts: 1,
    requestedBy: ctx.principal.id,
  });
  return { fileId: assetId, jobId, sourceFileIds: assetIds };
}

/**
 * Split one PDF into new assets, one per page range.
 * `parentId` uses the same folder gate as other asset inserts.
 */
export async function splitPdf(
  rt: ServiceHandle,
  assetId: string,
  ranges: number[][],
  ctx: RequestContext,
  describe?: boolean,
  parentId?: string | null,
): Promise<{
  sourceFileId: string;
  fileIds: string[];
  jobId: string;
}> {
  return rt.traced(
    ctx,
    'process.request',
    () => ({
      'filevora.file.id': assetId,
      'filevora.count': Array.isArray(ranges) ? ranges.length : undefined,
    }),
    () => rt.queuePdfSplit(assetId, ranges, ctx, describe, parentId),
  );
}

export async function queuePdfSplit(
  rt: ServiceHandle,
  assetId: string,
  ranges: number[][],
  ctx: RequestContext,
  describe?: boolean,
  parentId?: string | null,
): Promise<{
  sourceFileId: string;
  fileIds: string[];
  jobId: string;
}> {
  const source = await rt.readFile(assetId, ctx);
  if (source.detectedMime !== 'application/pdf') {
    throw fail('TRANSFORM_REJECTED', {
      message: 'Split applies to PDF assets.',
      context: {
        field: 'assetId',
        reason: `Asset ${assetId} is ${source.detectedMime ?? 'unknown'}.`,
        detectedType: source.detectedMime,
        validOperations: ['pdf.text', 'pdf.pages', 'pdf.removePages'],
      },
    });
  }
  if (ranges.length < 1 || ranges.length > 20) {
    throw fail('TRANSFORM_REJECTED', {
      message: 'Split needs between 1 and 20 page ranges.',
      context: {
        field: 'ranges',
        reason: 'Split needs between 1 and 20 page ranges.',
        detectedType: 'application/pdf',
        validOperations: ['pdf.text', 'pdf.pages', 'pdf.removePages'],
      },
    });
  }
  const assetIds = ranges.map(() => createId('file'));
  const wanted = rt.wantsDescribe(ctx, describe);
  const quota = quotaJobFields(rt.resolvedQuota(ctx));
  const perPiece =
    ranges.length > 0 ? Math.ceil(source.bytes / ranges.length) : source.bytes;
  // One transaction so a mid-loop quota failure cannot leave orphan reserved rows.
  const sql = await rt.db();
  await sql.transaction(async () => {
    for (const id of assetIds) {
      await rt.insertQueuedPdf(id, 'split.pdf', ctx, perPiece, {
        sql,
        parentId,
      });
    }
  });
  await rt.bumpUsageCache(ctx.principal.tenantId);
  for (const id of assetIds) {
    if (wanted) await rt.markDescribe(id);
  }
  const jobId =
    rt.config.processing.mode === 'sync'
      ? `inline_${assetId}`
      : createId('job');
  await rt.dispatchJob({
    id: jobId,
    fileId: assetId,
    tenantId: ctx.principal.tenantId,
    type: 'pdf.split',
    payload: {
      schemaVersion: 1,
      outputs: assetIds.map((id, index) => ({
        assetId: id,
        pages: ranges[index] ?? [],
      })),
      quota,
      ownerId: rt.quotaOwnerId(ctx),
    },
    maxAttempts: 1,
    requestedBy: ctx.principal.id,
  });
  return { sourceFileId: assetId, fileIds: assetIds, jobId };
}

export async function insertQueuedPdf(
  rt: ServiceHandle,
  id: string,
  name: string,
  ctx: RequestContext,
  reserveBytes = 0,
  opts?: { sql?: Sql; parentId?: string | null },
): Promise<void> {
  const now = nowIso();
  const reservedOwner = rt.quotaOwnerId(ctx);
  const displayName = displayNameForInsert(name, id);
  const write = async (sql: Sql) => {
    const parentId = await rt.parentForNewFile(sql, ctx, opts?.parentId);
    if (reserveBytes > 0) {
      await rt.assertQuota(ctx, reserveBytes, {
        sql,
        ownerId: reservedOwner,
        mode: 'transform',
      });
    }
    await sql.run(
      `INSERT INTO files (
          id, tenant_id, owner_id, original_name, display_name, parent_id, declared_mime, detected_mime, bytes, checksum,
          original_object_key, visibility, upload_state, processing_state, preset, metadata_json,
          pinned, created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'application/pdf', 'application/pdf', ?, NULL, NULL, 'private', 'verified', 'queued', ?, '{}', 0, ?, ?, NULL)`,
      [
        id,
        ctx.principal.tenantId,
        reservedOwner,
        name,
        displayName,
        parentId,
        reserveBytes,
        'pdf-text',
        now,
        now,
      ],
    );
    await sql.run('UPDATE files SET url_salt = ? WHERE id = ?', [
      rt.freshSalt(),
      id,
    ]);
  };
  if (opts?.sql) {
    await write(opts.sql);
    return;
  }
  const sql = await rt.db();
  await sql.transaction(async () => write(sql));
}

/**
 * Queue a transform and return immediately. `replace` defaults to false and
 * creates a new asset id. Pass `replace: true` to overwrite the existing
 * asset id in place.
 */
export async function transform(
  rt: ServiceHandle,
  assetId: string,
  input: TransformRequest,
  ctx: RequestContext,
): Promise<TransformLaunch> {
  return rt.traced(
    ctx,
    'process.request',
    () => ({
      'filevora.file.id': assetId,
      'filevora.preset': rt.knownPreset(
        isRecord(input) ? input.preset : undefined,
      ),
    }),
    () => rt.queueTransform(assetId, input, ctx),
  );
}

export async function queueTransform(
  rt: ServiceHandle,
  assetId: string,
  input: TransformRequest,
  ctx: RequestContext,
): Promise<TransformLaunch> {
  const raw = isRecord(input) ? input : {};
  const webhook = webhookRequest(raw.webhook);
  const body = withoutWebhook(raw);
  const located = await rt.locateOriginal(assetId, ctx);
  const prefix = await (await rt.driver()).getObjectRange(located.key, 0, 63);
  const detected = sniffMime(prefix);
  rt.tel.setAttributes({ 'filevora.file.kind': telemetryKind(detected) });
  if (!detected) {
    throw fail('TRANSFORM_REJECTED', {
      message: 'The original file did not match a supported type.',
      context: {
        field: 'operations',
        reason: 'The original bytes did not match image, video, or PDF.',
        detectedType: null,
        validOperations: [],
        validPresets: [],
      },
    });
  }
  const expanded = expandTransform(
    body,
    detected,
    rt.config.presets,
    rt.config.defaults.thumbnailWidth,
  );
  if (expanded.mode === 'versions') {
    const now = nowIso();
    // A lone `video.hls` (or an HLS-only preset) is its own job type; the
    // transform's options travel on the job, so a retry encodes the same.
    // It gets its own job id in sync mode too: a later reprocess reads the
    // options back from that row (`inline_{fileId}` keeps its first type
    // and descriptor).
    const hlsOnly = isHlsOnlyPreset(expanded.preset);
    const jobId =
      rt.config.processing.mode === 'sync' && !hlsOnly
        ? `inline_${assetId}`
        : createId('job');
    await (
      await rt.db()
    ).run(
      `UPDATE files SET preset = ?, processing_state = 'queued', updated_at = ? WHERE id = ?`,
      [expanded.preset.name, now, assetId],
    );
    if (rt.config.processing.mode !== 'sync') {
      await removeProcessingJob({
        env: rt.config.env,
        redisUrl: rt.config.queue.redisUrl,
        id: `preset_${assetId}`,
        scope: queueScope(rt.config),
      });
    }
    await rt.dispatchJob({
      id: jobId,
      fileId: assetId,
      tenantId: ctx.principal.tenantId,
      type: hlsOnly ? HLS_JOB_TYPE : 'preset',
      payload: hlsOnly
        ? hlsJobPayload({
            preset: expanded.preset.name,
            hls: hlsPresetOptions(expanded.preset),
            // A transform always encodes a new package.
            onlyFailed: false,
          })
        : {
            schemaVersion: 1,
            preset: expanded.preset.name,
            ...(expanded.preset.name === 'frames' ||
            expanded.preset.name === 'pdf-stills' ||
            expanded.preset.name === 'audio-tools' ||
            expanded.preset.name === HLS_TRANSFORM_PRESET
              ? { outputs: expanded.preset.outputs }
              : {}),
            // An HLS transform always encodes a new package (other options
            // than the stored one are the usual reason to send it).
            ...(publishesHls(expanded.preset) ? { onlyFailed: false } : {}),
          },
      maxAttempts: rt.config.queue.maxAttempts,
      requestedBy: ctx.principal.id,
    });
    return {
      launched: true,
      jobId,
      fileId: assetId,
      sourceFileId: assetId,
      replace: false,
    };
  }
  const config = {
    replace: expanded.replace,
    operations: expanded.operations,
  };
  const bounds = await measureOriginal(
    await rt.driver(),
    located.key,
    detected,
    rt.config.processing.ffprobePath,
  );
  assertTransformFits(config.operations, detected, bounds);
  const replace = config.replace === true;
  const targetId = replace ? assetId : createId('file');
  const now = nowIso();
  const jobId =
    rt.config.processing.mode === 'sync'
      ? `inline_${targetId}`
      : createId('job');
  const metadata = {
    ...(located.row ? safeMeta(located.row.metadata_json) : {}),
    filevoraJobId: jobId,
    filevoraTransform: '1',
    ...(await rt.checkedWebhook(webhook)),
  };
  const quota = quotaJobFields(rt.resolvedQuota(ctx));
  const reservedOwner = rt.quotaOwnerId(ctx);
  const reserveBytes = located.row?.bytes ?? 0;
  const sourceName = located.row?.original_name ?? 'transform';
  if (!replace) {
    const displayName = displayNameForInsert(sourceName, targetId);
    const sql = await rt.db();
    await sql.transaction(async () => {
      if (reserveBytes > 0) {
        await rt.assertQuota(ctx, reserveBytes, {
          sql,
          ownerId: reservedOwner,
          mode: 'transform',
        });
      }
      await sql.run(
        `INSERT INTO files (
            id, tenant_id, owner_id, original_name, display_name, parent_id, declared_mime, detected_mime, bytes, checksum,
            original_object_key, visibility, upload_state, processing_state, preset, metadata_json,
            pinned, created_at, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL, 'private', 'verified', 'queued', ?, ?, 0, ?, ?, NULL)`,
        [
          targetId,
          ctx.principal.tenantId,
          reservedOwner,
          sourceName,
          displayName,
          detected,
          detected,
          reserveBytes,
          rt.config.defaults.preset,
          JSON.stringify(metadata),
          now,
          now,
        ],
      );
      await sql.run('UPDATE files SET url_salt = ? WHERE id = ?', [
        rt.freshSalt(),
        targetId,
      ]);
    });
    await rt.bumpUsageCache(ctx.principal.tenantId);
  } else {
    await (
      await rt.db()
    ).run(
      `UPDATE files SET processing_state = 'queued', metadata_json = ?, updated_at = ? WHERE id = ?`,
      [JSON.stringify(metadata), now, targetId],
    );
  }
  if (rt.config.processing.mode !== 'sync') {
    await removeProcessingJob({
      env: rt.config.env,
      redisUrl: rt.config.queue.redisUrl,
      id: `preset_${assetId}`,
      scope: queueScope(rt.config),
    });
  }
  await rt.dispatchJob({
    id: jobId,
    fileId: targetId,
    tenantId: ctx.principal.tenantId,
    type: 'transform',
    payload: {
      schemaVersion: 1,
      sourceFileId: assetId,
      sourceKey: located.key,
      mime: detected,
      operations: config.operations,
      quota,
      ownerId: reservedOwner,
    },
    maxAttempts: 1,
    requestedBy: ctx.principal.id,
  });
  return {
    launched: true,
    jobId,
    fileId: targetId,
    sourceFileId: assetId,
    replace,
  };
}

export async function normalize(
  rt: ServiceHandle,
  fileId: string,
  input: {
    kind: 'tabular' | 'pdf';
    schema?: {
      columns: Record<string, import('../types/index.js').NormalizeColumn>;
    };
    invalidRows?: 'collect' | 'fail';
    sheet?: string;
  },
  ctx: RequestContext,
): Promise<{
  fileId: string;
  schemaVersion: number;
  output: { format: string; variantId: string };
  body: Record<string, unknown>;
}> {
  const record = await rt.readFile(fileId, ctx);
  const row = await (
    await rt.db()
  ).get<FileRow>('SELECT * FROM files WHERE id = ? AND tenant_id = ?', [
    fileId,
    ctx.principal.tenantId,
  ]);
  if (!row?.original_object_key) throw fail('NOT_FOUND');
  const bytes = Buffer.from(
    await readAll(await (await rt.driver()).getObject(row.original_object_key)),
  );
  let body: Record<string, unknown>;
  if (input.kind === 'pdf' || row.detected_mime === 'application/pdf') {
    const pdf = readPdf(bytes);
    const preview = await renderPdfFirstPage(bytes);
    let previewBody: Record<string, unknown> = {
      available: false,
      code: 'PROCESSOR_UNAVAILABLE' as const,
    };
    if (preview.available) {
      const previewId = createId('variant');
      const previewKey = assetObjectKey(
        ctx.principal.tenantId,
        fileId,
        'page-1',
        'png',
      );
      await (
        await rt.driver()
      ).putObject({
        key: previewKey,
        body: preview.png,
        contentType: 'image/png',
      });
      await (
        await rt.db()
      ).run(
        `INSERT INTO variants (id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, checksum, width, height, status, created_at)
           VALUES (?, ?, 'page-1', 'pdf-preview', 1, ?, 'image/png', ?, ?, ?, ?, 'ready', ?)`,
        [
          previewId,
          fileId,
          previewKey,
          preview.png.byteLength,
          sha256(preview.png),
          preview.width,
          preview.height,
          nowIso(),
        ],
      );
      previewBody = {
        available: true,
        variantId: previewId,
        width: preview.width,
        height: preview.height,
        mime: 'image/png',
      };
    }
    body = {
      text: pdf.text,
      pageCount: pdf.pageCount,
      preview: previewBody,
      ...(pdf.code ? { code: pdf.code } : {}),
    };
  } else if (
    row.detected_mime === 'text/csv' ||
    record.declaredMime === 'text/csv'
  ) {
    const table = normalizeCsv(
      bytes.toString('utf8'),
      input.schema?.columns ?? {},
      input.invalidRows ?? 'collect',
    );
    body = { ...table };
  } else if (
    row.detected_mime === 'application/zip' ||
    record.declaredMime.includes('spreadsheetml')
  ) {
    const table = await normalizeXlsx(
      bytes,
      input.schema?.columns ?? {},
      input.sheet,
    );
    body = { ...table };
  } else throw fail('UNSUPPORTED_MIME');
  const payload = Buffer.from(JSON.stringify(body));
  const id = createId('variant');
  const key = assetObjectKey(
    ctx.principal.tenantId,
    fileId,
    'normalized',
    'json',
  );
  await (
    await rt.driver()
  ).putObject({
    key,
    body: payload,
    contentType: 'application/json',
  });
  await (
    await rt.db()
  ).run(
    `INSERT INTO variants (id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, checksum, status, created_at)
       VALUES (?, ?, 'normalized', 'normalize', 1, ?, 'application/json', ?, ?, 'ready', ?)`,
    [id, fileId, key, payload.byteLength, sha256(payload), nowIso()],
  );
  return {
    fileId,
    schemaVersion: 1,
    output: { format: 'json', variantId: id },
    body,
  };
}
