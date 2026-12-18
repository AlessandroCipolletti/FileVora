import type { CreateUploadInput } from './service-model.js';
import type {
  DedupMode,
  FileRecord,
  Upload,
  Visibility,
} from '../types/index.js';
import type { RequestContext } from './request-context.js';
import type { ServiceHandle } from './service-runtime.js';
import {
  applyDisclosure,
  applyInstantDedupOnCreate,
  type DedupApplyResult,
} from './dedup.js';
import { applyDedupAfterVerify } from './dedup-verify.js';
import { nowIso } from '../ids.js';
import { recordDedupHit } from '../telemetry/dedup.js';
import { resolveFileParent } from './folders.js';
import { safeMeta } from './service-helpers.js';

export async function tryInstantDedupOnCreate(
  rt: ServiceHandle,
  args: {
    input: CreateUploadInput;
    ctx: RequestContext;
    sql: Awaited<ReturnType<ServiceHandle['db']>>;
    filename: string;
    mimeType: string;
    preset: string;
    visibility: Visibility;
    metadata: Record<string, string>;
    reservedOwner: string;
    wanted: boolean;
  },
): Promise<Upload | null> {
  const checksum = args.input.checksum;
  if (!checksum) return null;
  const parentId = await resolveFileParent(
    rt.config,
    args.sql,
    args.ctx.principal.tenantId,
    args.input.parentId,
  );
  const dedup = await applyInstantDedupOnCreate({
    sql: args.sql,
    config: rt.config,
    ctx: args.ctx,
    ownerId: args.reservedOwner,
    checksum,
    bytes: args.input.bytes,
    declaredMime: args.mimeType,
    filename: args.filename,
    rawFilename: args.input.filename,
    preset: args.preset,
    visibility: args.visibility,
    metadata: args.metadata,
    parentId,
    onDuplicate: args.input.onDuplicate,
    wantedDescribe: args.wanted,
    freshSalt: () => rt.freshSalt(),
    assertQuota: () =>
      rt.assertQuota(args.ctx, args.input.bytes, {
        sql: args.sql,
        ownerId: args.reservedOwner,
        mode: 'chunked',
      }),
  });
  if (!dedup?.handled || !dedup.fileId) return null;
  rt.recordDedupTelemetry(args.ctx, dedup);
  await rt.emitDedupWebhooks(dedup.fileId, args.ctx, dedup, args.mimeType);
  if (args.wanted) await rt.markDescribe(dedup.fileId);
  const record = await rt.readFile(dedup.fileId, args.ctx);
  await rt.bumpUsageCache(args.ctx.principal.tenantId);
  const file = applyDisclosure(record, dedup.disclosure);
  const now = nowIso();
  return {
    id: `instant_${dedup.fileId}`,
    fileId: dedup.fileId,
    tenantId: args.ctx.principal.tenantId,
    ownerId: args.reservedOwner,
    status: 'verified',
    transport: 'chunked-http',
    partSize: 0,
    declaredBytes: args.input.bytes,
    partCount: 0,
    expiresAt: now,
    receivedParts: [],
    deduplicated: true,
    file,
  };
}

export function dedupOnDuplicateFromMeta(
  rt: ServiceHandle,
  raw: string,
): DedupMode | undefined {
  const meta = safeMeta(raw);
  const value = meta.filevoraOnDuplicate;
  if (value === 'store' || value === 'share' || value === 'return-existing') {
    return value;
  }
  return undefined;
}

export async function runDedupIfConfigured(
  rt: ServiceHandle,
  input: {
    fileId: string;
    checksum: string;
    bytes: number;
    detectedMime: string;
    tempObjectKey: string | null;
    onDuplicate?: DedupMode;
    isText?: boolean;
    textContent?: string;
  },
  ctx: RequestContext,
): Promise<FileRecord | null> {
  const sql = await rt.db();
  const ownerRow = await sql.get<{ owner_id: string }>(
    'SELECT owner_id FROM files WHERE id = ?',
    [input.fileId],
  );
  if (!ownerRow) return null;
  const storage = await rt.driver();
  const dedup = await applyDedupAfterVerify(
    {
      sql,
      storage,
      config: rt.config,
      ctx,
      fileId: input.fileId,
      tenantId: ctx.principal.tenantId,
      ownerId: ownerRow.owner_id,
      checksum: input.checksum,
      bytes: input.bytes,
      detectedMime: input.detectedMime,
      tempObjectKey: input.tempObjectKey,
      onDuplicate: input.onDuplicate,
      isText: input.isText,
      textContent: input.textContent,
    },
    ctx.authorize,
  );
  if (!dedup.handled || !dedup.fileId) return null;
  rt.recordDedupTelemetry(ctx, dedup);
  await rt.emitDedupWebhooks(dedup.fileId, ctx, dedup, input.detectedMime);
  await rt.finishDescribe(dedup.fileId);
  const record = await rt.readFile(dedup.fileId, ctx);
  return applyDisclosure(record, dedup.disclosure);
}

export async function finishDedupedUpload(
  rt: ServiceHandle,
  deduped: FileRecord,
  fileId: string,
  ctx: RequestContext,
  inline: {
    detectedMime: string;
    bytes: number;
    originalKey: string;
  },
): Promise<FileRecord> {
  await rt.bumpUsageCache(ctx.principal.tenantId);
  if (deduped.id !== fileId) return deduped;
  const record = await rt.readFileAfterVerifiedUpload(fileId, ctx, inline);
  return applyDisclosure(record, {
    deduplicated: deduped.deduplicated,
    dedupOutcome: deduped.dedupOutcome,
    duplicateOf: deduped.duplicateOf,
  });
}

export function recordDedupTelemetry(
  rt: ServiceHandle,
  ctx: RequestContext,
  dedup: DedupApplyResult,
): void {
  const hit = dedup.dedupTelemetry;
  if (!hit) return;
  recordDedupHit(
    rt.tel,
    rt.config,
    hit.outcome,
    hit.savedBytes,
    ctx.principal.tenantId,
  );
}

export async function emitDedupWebhooks(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
  dedup: DedupApplyResult,
  mime: string,
): Promise<void> {
  const extras = dedup.eventDeduplicated ? { deduplicated: true } : undefined;
  if (dedup.enqueueProcessing) {
    const queued = await rt.enqueuePreset(fileId, mime, ctx);
    if (!queued) {
      await rt.queueWebhook(fileId, ctx, 'upload.completed', extras);
    }
  } else if (dedup.processingComplete) {
    await rt.queueWebhook(fileId, ctx, 'upload.completed', extras);
    await rt.queueWebhook(fileId, ctx, 'processing.completed', extras);
  }
}
