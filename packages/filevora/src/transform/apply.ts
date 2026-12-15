import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { fail, isFileSdkError } from '../errors/error.js';
import {
  assetObjectKey,
  createId,
  extensionForMime,
  nowIso,
  sha256,
} from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import { probeMedia, runFfmpeg } from '../processors/ffmpeg.js';
import {
  recordProcessingProgress,
  recordRunnerPid,
} from '../queue/processing-queue.js';
import { assertQuotaLimits, type ResolvedQuota } from '../server/quota.js';
import {
  contentOwnedAmong,
  finalizeContentRelease,
  isContentTreeObjectKey,
  prepareSharedReplace,
} from '../server/content-ref.js';
import { deleteByPrefix } from '../storage/batch-delete.js';
import { materialize } from '../storage/stage.js';
import { traceStep } from '../telemetry/index.js';
import type { StorageDriver } from '../types/index.js';
import type { ExifMode } from '../safety/exif.js';
import type { MalwareScanner } from '../safety/scan.js';
import type { FileTransformOperation } from './schema.js';

export async function measureOriginal(
  storage: StorageDriver,
  key: string,
  mime: string,
  ffprobe: string,
): Promise<{
  width?: number;
  height?: number;
  durationMs?: number;
  pageCount?: number;
}> {
  const local = await materialize(storage, key);
  const absolute = local.path;
  try {
    if (mime.startsWith('image/')) {
      const sharp = (await import('sharp')).default;
      const meta = await sharp(absolute).metadata();
      return {
        ...(meta.width ? { width: meta.width } : {}),
        ...(meta.height ? { height: meta.height } : {}),
      };
    }
    if (mime.startsWith('video/')) {
      const probe = await probeMedia(ffprobe, absolute, 15_000);
      return {
        ...(probe.width ? { width: probe.width } : {}),
        ...(probe.height ? { height: probe.height } : {}),
        durationMs: probe.durationMs,
      };
    }
    if (mime === 'application/pdf') {
      const doc = await PDFDocument.load(readFileSync(absolute));
      return { pageCount: doc.getPageCount() };
    }
    return {};
  } finally {
    await local.cleanup();
  }
}

export async function applyAssetTransform(input: {
  sql: Sql;
  storage: StorageDriver;
  ffmpeg: string;
  ffprobe: string;
  timeoutMs: number;
  jobId: string;
  sourceId: string;
  targetId: string;
  tenantId: string;
  mime: string;
  sourceKey: string;
  operations: FileTransformOperation[];
  exif?: ExifMode;
  scanner?: MalwareScanner;
  /** When set, re-check quota before writing final original bytes. */
  quota?: ResolvedQuota;
  ownerId?: string;
}): Promise<void> {
  const local = await materialize(input.storage, input.sourceKey);
  const sourcePath = local.path;
  try {
    const startedAt = Date.now();
    let body: Buffer;
    let outMime = input.mime;
    if (input.mime.startsWith('image/')) {
      body = await applyImage(
        sourcePath,
        input.operations,
        input.exif ?? 'gps',
      );
      outMime = input.mime === 'image/jpeg' ? 'image/jpeg' : 'image/png';
      await recordProcessingProgress(input.targetId, 1, startedAt);
    } else if (input.mime.startsWith('video/')) {
      body = await applyVideo(sourcePath, input, startedAt);
      outMime = 'video/mp4';
    } else if (input.mime === 'application/pdf') {
      body = await applyPdf(sourcePath, input.operations);
      await recordProcessingProgress(input.targetId, 1, startedAt);
    } else {
      throw fail('TRANSFORM_REJECTED', {
        message: `No transform is valid for ${input.mime}.`,
        context: { detectedType: input.mime },
      });
    }
    const extension = extensionForMime(outMime);
    const preferred = assetObjectKey(
      input.tenantId,
      input.targetId,
      'original',
      extension,
    );
    const replacing = input.sourceId === input.targetId;
    const prepared = replacing
      ? await prepareSharedReplace(input.sql, input.storage, {
          tenantId: input.tenantId,
          fileId: input.targetId,
          sourceKey: input.sourceKey,
          preferredKey: preferred,
          extension,
          detachFile: true,
        })
      : {
          key: preferred,
          preserveSource: false,
          contentId: null,
          release: false,
        };
    const key = prepared.key;
    await input.storage.putObject({ key, body, contentType: outMime });
    if (input.scanner) {
      let verdict: 'clean' | 'infected';
      try {
        verdict = await input.scanner.scan({
          fileId: input.targetId,
          mime: outMime,
          bytes: body,
        });
      } catch (error) {
        // MalwareScanner contract: a throw is a failed scan (retryable),
        // the same mapping the upload path uses.
        await input.storage.deleteObject(key).catch(() => undefined);
        if (isFileSdkError(error)) throw error;
        throw fail('MALWARE_SCAN_FAILED');
      }
      if (verdict === 'infected') {
        await input.storage.deleteObject(key);
        throw fail('MALWARE_DETECTED');
      }
    }
    if (
      input.sourceId === input.targetId &&
      input.sourceKey !== key &&
      !prepared.preserveSource
    ) {
      await input.storage.deleteObject(input.sourceKey);
    }
    if (input.sourceId === input.targetId) {
      await deleteSiblingVariants(
        input.sql,
        input.storage,
        input.tenantId,
        input.targetId,
        [key],
      );
      await input.sql.run(
        `UPDATE variants SET status = 'deleted' WHERE file_id = ?`,
        [input.targetId],
      );
    }
    const now = nowIso();
    let width: number | null = null;
    let height: number | null = null;
    if (outMime.startsWith('image/')) {
      const sharp = (await import('sharp')).default;
      const meta = await sharp(body).metadata();
      width = meta.width ?? null;
      height = meta.height ?? null;
    }
    await input.sql.run(
      `INSERT INTO variants (
        id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, width, height,
        duration_ms, checksum, status, created_at
      ) VALUES (?, ?, '_original', 'transform', 1, ?, ?, ?, ?, ?, NULL, ?, 'ready', ?)`,
      [
        createId('variant'),
        input.targetId,
        key,
        outMime,
        body.byteLength,
        width,
        height,
        sha256(body),
        now,
      ],
    );
    await input.sql.transaction(async () => {
      if (input.quota) {
        await assertQuotaLimits(input.sql, input.quota, {
          tenantId: input.tenantId,
          ownerId: input.ownerId ?? input.tenantId,
          incomingBytes: body.byteLength,
          excludeFileId: input.targetId,
        });
      }
      await input.sql.run(
        `UPDATE files SET detected_mime = ?, declared_mime = ?, bytes = ?, checksum = ?,
        original_object_key = ?, upload_state = 'verified', processing_state = 'ready', updated_at = ?
       WHERE id = ?`,
        [
          outMime,
          outMime,
          body.byteLength,
          sha256(body),
          key,
          now,
          input.targetId,
        ],
      );
    });
    if (prepared.release && prepared.contentId) {
      await finalizeContentRelease(
        input.sql,
        input.storage,
        prepared.contentId,
      );
    }
  } finally {
    await local.cleanup();
  }
}

async function applyImage(
  source: string,
  operations: FileTransformOperation[],
  exif: ExifMode,
): Promise<Buffer> {
  const sharp = (await import('sharp')).default;
  let pipeline = sharp(source).rotate();
  for (const operation of operations) {
    if (operation.op === 'image.crop') {
      pipeline = pipeline.extract({
        left: operation.x,
        top: operation.y,
        width: operation.width,
        height: operation.height,
      });
    } else if (operation.op === 'image.resize') {
      pipeline = pipeline.resize({
        width: operation.width,
        ...(operation.height ? { height: operation.height } : {}),
        fit: operation.fit ?? 'cover',
      });
    }
  }
  if (exif === 'none') pipeline = pipeline.withMetadata();
  return traceStep('sharp', 'filevora.processing.sharp', {}, async () => {
    const meta = await sharp(source).metadata();
    if (meta.format === 'jpeg') {
      return pipeline.jpeg({ quality: 90 }).toBuffer();
    }
    return pipeline.png().toBuffer();
  });
}

async function applyVideo(
  source: string,
  input: {
    ffmpeg: string;
    timeoutMs: number;
    jobId: string;
    targetId: string;
    operations: FileTransformOperation[];
  },
  startedAt: number,
): Promise<Buffer> {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const work = mkdtempSync(path.join(tmpdir(), 'filevora-transform-'));
  const output = path.join(work, 'out.mp4');
  const filters: string[] = [];
  let start: number | undefined;
  let end: number | undefined;
  for (const operation of input.operations) {
    if (operation.op === 'video.crop') {
      filters.push(
        `crop=${operation.width}:${operation.height}:${operation.x}:${operation.y}`,
      );
    } else if (operation.op === 'video.resize') {
      filters.push(
        operation.width
          ? `scale=${operation.width}:${operation.height}`
          : `scale=-2:${operation.height}`,
      );
    } else if (operation.op === 'video.trim') {
      start = operation.startMs / 1000;
      end = operation.endMs / 1000;
    }
  }
  const args = ['-y', '-i', source];
  if (start !== undefined) args.push('-ss', String(start));
  if (end !== undefined) args.push('-to', String(end));
  if (filters.length > 0) args.push('-vf', filters.join(','));
  args.push(
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-pix_fmt',
    'yuv420p',
    '-an',
    '-progress',
    'pipe:1',
    output,
  );
  try {
    await runFfmpeg(input.ffmpeg, args, {
      timeoutMs: input.timeoutMs,
      durationMs: end && start !== undefined ? (end - start) * 1000 : undefined,
      onPid: (pid) => {
        void recordRunnerPid(input.jobId, pid);
      },
      onProgress: (ratio) => {
        void recordProcessingProgress(input.targetId, ratio, startedAt);
      },
      operation: 'transform',
    });
    return readFile(output);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function applyPdf(
  source: string,
  operations: FileTransformOperation[],
): Promise<Buffer> {
  const doc = await PDFDocument.load(readFile(source));
  const remove = new Set<number>();
  for (const operation of operations) {
    if (operation.op !== 'pdf.removePages') continue;
    for (const page of operation.pages) remove.add(page - 1);
  }
  for (const index of [...remove].sort((left, right) => right - left)) {
    doc.removePage(index);
  }
  return Buffer.from(await doc.save());
}

async function deleteSiblingVariants(
  sql: Sql,
  storage: StorageDriver,
  tenantId: string,
  assetId: string,
  preserve: readonly string[],
): Promise<void> {
  const { tenantPath } = await import('../ids.js');
  const prefix = `${tenantPath(tenantId)}/${assetId}_`;
  const listed = await storage.list(prefix);
  const owned = await contentOwnedAmong(
    sql,
    listed.map((item) => item.key),
  );
  const keep = new Set(preserve);
  const result = await deleteByPrefix(storage, prefix, {
    keep: (key) =>
      keep.has(key) ||
      key.includes('_original.') ||
      owned.has(key) ||
      isContentTreeObjectKey(key),
  });
  // Before batching, a failed delete rejected the transform with the raw
  // driver error; it still fails, as the catalog code for storage failures.
  if (result.errors.length > 0) {
    throw fail('STORAGE_UNAVAILABLE', {
      message: 'Could not delete the previous versions.',
    });
  }
}

function readFile(file: string): Buffer {
  return readFileSync(file);
}
