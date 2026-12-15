/**
 * Publish one HLS package: encode, upload segments while FFmpeg runs, upload
 * playlists last, switch the `hls` version row to the new package in one SQL
 * transaction, then delete the previous package. Readers see the old package
 * or the new one, never a mix. On failure or cancel the new prefix is removed
 * and the old package and row stay as they were.
 *
 * @experimental HLS output (ADR 0030).
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fail, isFileSdkError } from '../errors/error.js';
import { createId, nowIso, sha256 } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import { hasVersionMetadataColumn } from '../metadata/version-columns.js';
import { probeMedia } from '../processors/ffmpeg.js';
import {
  contentOwnsKey,
  isContentTreeObjectKey,
} from '../server/content-ref.js';
import { deleteByPrefix } from '../storage/batch-delete.js';
import { materialize } from '../storage/stage.js';
import {
  currentTelemetry,
  NOOP_SPAN,
  type TelemetrySpan,
} from '../telemetry/index.js';
import type { StorageDriver } from '../types/index.js';
import { encodeHls, type HlsEncodePlan, masterPlaylistFor } from './encoder.js';
import {
  HLS_MIME,
  HLS_SUBPATH_RE,
  HLS_VERSION_NAME,
  contentHlsPackagePrefix,
  hlsPackagePrefix,
  newPackageId,
} from './keys.js';
import type { HlsOptions } from './ladder.js';
import {
  type HlsPackageMetadata,
  readHlsMetadata,
  writeHlsMetadata,
} from './metadata.js';
import { parseMasterPlaylist, parseMediaPlaylist } from './playlist.js';
import { type SegmentUploader, startSegmentUploader } from './uploader.js';

const MASTER = 'master.m3u8';

/** @experimental */
export interface PublishHlsInput {
  sql: Sql;
  storage: StorageDriver;
  file: {
    id: string;
    tenant_id: string;
    detected_mime: string | null;
    original_object_key: string | null;
    content_id?: string | null;
  };
  /** Resolved options (operation over config over defaults). */
  options: HlsOptions;
  /** Stored as `recipe_id` of the `hls` row, e.g. the preset name `video-hls`. */
  recipeId: string;
  ffmpeg: string;
  ffprobe: string;
  timeoutMs: number;
  maxDurationSeconds: number;
  maxOutputHeight: number;
  jobId: string;
  signal?: AbortSignal;
  /** When true (default, like other presets), a ready `hls` row is kept and nothing is encoded. */
  onlyFailed?: boolean;
  /** 0..1 over encode (to 0.9), upload and publish. */
  onProgress?: (ratio: number) => void;
  onPid?: (pid: number) => void;
  /**
   * Runs inside the switch transaction, after the file row is locked. Throw
   * (e.g. `CANCELLED` when the job was cancelled meanwhile) to keep the
   * previous package: nothing is switched and the new prefix is removed.
   */
  beforeSwitch?: () => Promise<void>;
  /** `processing.tempDir`; default `os.tmpdir()`. */
  tempDir?: string;
  /** @internal Called with the job's temp directory (tests measure local disk use). */
  onTempDir?: (dir: string) => void;
  /** @internal Uploader poll interval in ms (default 500). */
  uploadPollMs?: number;
  /** @internal Concurrent segment PUTs (default 4). */
  uploadConcurrency?: number;
}

/** @experimental */
export interface PublishHlsResult {
  packageId: string;
  bytes: number;
  skipped: boolean;
  previousPackageId: string | null;
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'job';
}

function storageError(error: unknown): Error {
  if (isFileSdkError(error)) return error;
  return fail('STORAGE_UNAVAILABLE', {
    message: 'The HLS master playlist could not be uploaded.',
  });
}

/**
 * Refuse to publish a package a player could not play to the end: every
 * playlist the master names, and every init and media segment those playlists
 * name, must be among the uploaded objects, and every media playlist must be
 * a finished VOD playlist. Local media playlists are still in `outDir`.
 */
async function assertPackageComplete(
  outDir: string,
  master: string,
  uploaded: ReadonlySet<string>,
  keyFor: (subPath: string) => string,
): Promise<void> {
  const incomplete = () =>
    fail('FFMPEG_FAILED', {
      message: 'FFmpeg did not write a complete HLS package.',
    });
  const stored = (subPath: string): boolean =>
    HLS_SUBPATH_RE.test(subPath) && uploaded.has(keyFor(subPath));
  const parsed = parseMasterPlaylist(master);
  const playlists = parsed.variants.map((variant) => variant.uri);
  if (parsed.audio) playlists.push(parsed.audio.uri);
  if (parsed.variants.length === 0) throw incomplete();
  for (const playlist of new Set(playlists)) {
    if (!stored(playlist)) throw incomplete();
    let media;
    try {
      media = parseMediaPlaylist(
        await readFile(path.join(outDir, playlist), 'utf8'),
      );
    } catch {
      throw incomplete();
    }
    if (!media.endList || media.segments.length === 0) throw incomplete();
    const dir = path.posix.dirname(playlist);
    const resolve = (uri: string) =>
      path.posix.normalize(path.posix.join(dir, uri));
    if (media.map !== undefined && !stored(resolve(media.map))) {
      throw incomplete();
    }
    for (const segment of media.segments) {
      if (!stored(resolve(segment.uri))) throw incomplete();
    }
  }
}

function packageMetadata(
  packageId: string,
  plan: HlsEncodePlan,
  options: HlsOptions,
  master: string,
  segmentCount: number,
): HlsPackageMetadata {
  const variants = new Map(
    parseMasterPlaylist(master).variants.map((variant) => [
      variant.uri,
      variant,
    ]),
  );
  const renditions = [...plan.renditions]
    .sort((left, right) => left.short - right.short)
    .map((rendition) => {
      const variant = variants.get(`${rendition.name}/index.m3u8`);
      return {
        name: rendition.name,
        width: rendition.width,
        height: rendition.height,
        bitrate: variant?.bandwidth ?? rendition.maxrate,
        codecs: variant?.codecs ?? rendition.codecs,
      };
    });
  return {
    packageId,
    segmentSeconds: options.segmentSeconds,
    segmentFormat: plan.segmentFormat,
    audio: plan.hasAudio ? plan.audio : 'none',
    renditions,
    segmentCount,
    encoder: 'libx264',
  };
}

/**
 * @experimental
 * Encode the original of `file` into a new HLS package and make it the file's
 * `hls` version. See the module comment for the guarantees.
 */
export function publishHlsPackage(
  input: PublishHlsInput,
): Promise<PublishHlsResult> {
  const tel = currentTelemetry();
  if (!tel.active) return publishPackage(input, NOOP_SPAN);
  return tel.span('filevora.hls.publish', {}, (span) =>
    publishPackage(input, span),
  );
}

async function publishPackage(
  input: PublishHlsInput,
  span: TelemetrySpan,
): Promise<PublishHlsResult> {
  const { sql, storage, file } = input;
  if (!(await hasVersionMetadataColumn(sql))) {
    // 1.4.0 column; reads tolerate its absence, writing a package cannot.
    throw fail('INVALID_CONFIG', {
      message:
        'HLS output needs the filevora_asset_versions.metadata_json column. Run filevora migrate.',
    });
  }
  if (input.onlyFailed !== false) {
    const ready = await sql.get<{
      bytes: number;
      metadata_json: string | null;
    }>(
      `SELECT bytes, metadata_json FROM variants WHERE file_id = ? AND name = ? AND status = 'ready'`,
      [file.id, HLS_VERSION_NAME],
    );
    if (ready) {
      span.set({ 'filevora.outcome': 'skipped' });
      return {
        packageId: readHlsMetadata(ready.metadata_json)?.packageId ?? '',
        bytes: Number(ready.bytes),
        skipped: true,
        previousPackageId: null,
      };
    }
  }
  if (!file.original_object_key) throw fail('NOT_FOUND');
  if (input.signal?.aborted) throw fail('CANCELLED');

  const root = await mkdtemp(
    path.join(
      input.tempDir ?? tmpdir(),
      `filevora-hls-${safeName(input.jobId)}-`,
    ),
  );
  input.onTempDir?.(root);
  const outDir = path.join(root, 'out');
  const packageId = newPackageId();
  const prefix = file.content_id
    ? contentHlsPackagePrefix(file.tenant_id, file.content_id, packageId)
    : hlsPackagePrefix(file.tenant_id, file.id, packageId);
  const keyFor = (subPath: string) => {
    if (!HLS_SUBPATH_RE.test(subPath)) {
      throw fail('INVALID_RECIPE', {
        message: 'The HLS package path is not allowed.',
      });
    }
    return `${prefix}${subPath}`;
  };
  // Aborted by the caller's signal or by the first failed segment upload.
  const encodeAbort = new AbortController();
  const forwardAbort = () => encodeAbort.abort();
  input.signal?.addEventListener('abort', forwardAbort, { once: true });
  let uploader: SegmentUploader | undefined;
  let committed = false;
  try {
    const local = await materialize(storage, file.original_object_key, {
      dir: root,
    });
    const probe = await probeMedia(input.ffprobe, local.path, input.timeoutMs);
    if (probe.durationMs > input.maxDurationSeconds * 1000) {
      throw fail('INVALID_RECIPE', {
        message: 'The media is longer than the configured maximum.',
      });
    }

    uploader = startSegmentUploader({
      storage,
      outDir,
      keyFor,
      ...(input.uploadPollMs !== undefined
        ? { pollMs: input.uploadPollMs }
        : {}),
      ...(input.uploadConcurrency !== undefined
        ? { concurrency: input.uploadConcurrency }
        : {}),
      onError: () => encodeAbort.abort(),
    });
    let plan: HlsEncodePlan;
    try {
      plan = await encodeHls({
        ffmpeg: input.ffmpeg,
        source: local.path,
        outDir,
        probe,
        options: input.options,
        maxOutputHeight: input.maxOutputHeight,
        timeoutMs: input.timeoutMs,
        signal: encodeAbort.signal,
        ...(input.onPid ? { onPid: input.onPid } : {}),
        onProgress: (ratio) => input.onProgress?.(ratio * 0.9),
      });
    } catch (error) {
      // FFmpeg was stopped because an upload failed: report the storage error.
      if (uploader.errors().length > 0 && !input.signal?.aborted) {
        await uploader.flush();
      }
      throw error;
    }
    const uploaded = await uploader.flush();
    span.set({
      'filevora.hls.renditions': plan.renditions.length,
      'filevora.hls.segments': uploaded.segments,
    });
    if (input.signal?.aborted) throw fail('CANCELLED');

    const master = masterPlaylistFor(
      plan,
      await readFile(path.join(outDir, MASTER), 'utf8'),
    );
    await assertPackageComplete(outDir, master, new Set(uploaded.keys), keyFor);
    const masterBody = Buffer.from(master, 'utf8');
    const masterKey = keyFor(MASTER);
    try {
      await storage.putObject({
        key: masterKey,
        body: masterBody,
        contentType: HLS_MIME,
      });
    } catch (error) {
      throw storageError(error);
    }
    const bytes = uploaded.bytes + masterBody.byteLength;
    span.set({ 'filevora.bytes': bytes });
    input.onProgress?.(0.95);
    if (input.signal?.aborted) throw fail('CANCELLED');

    const metadata = packageMetadata(
      packageId,
      plan,
      input.options,
      master,
      uploaded.segments,
    );
    const top = [...plan.renditions].sort(
      (left, right) => right.short - left.short,
    )[0];
    const previous = await sql.transaction(async () => {
      // Lock the file row first (SQLite: BEGIN IMMEDIATE already serializes
      // writers). Two publishes of the same file from different processes then
      // switch one after the other: the later one sees, replaces, and deletes
      // the earlier package instead of leaving two `hls` rows behind.
      const live = await sql.get<{ id: string }>(
        `SELECT id FROM files WHERE id = ? AND deleted_at IS NULL AND trashed_at IS NULL${
          sql.dialect === 'sqlite' ? '' : ' FOR UPDATE'
        }`,
        [file.id],
      );
      if (!live) {
        throw fail('CANCELLED', {
          message: 'The file was deleted or moved to trash during HLS output.',
        });
      }
      await input.beforeSwitch?.();
      const rows = await sql.all<{
        storage_key: string | null;
        metadata_json: string | null;
      }>(
        `SELECT storage_key, metadata_json FROM variants WHERE file_id = ? AND name = ?`,
        [file.id, HLS_VERSION_NAME],
      );
      // One `hls` version per file, whatever recipe wrote the previous one.
      await sql.run(`DELETE FROM variants WHERE file_id = ? AND name = ?`, [
        file.id,
        HLS_VERSION_NAME,
      ]);
      await sql.run(
        `INSERT INTO variants (
          id, file_id, name, recipe_id, recipe_version, storage_key, mime, bytes, width, height,
          duration_ms, checksum, status, created_at, metadata_json
        ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)`,
        [
          createId('variant'),
          file.id,
          HLS_VERSION_NAME,
          input.recipeId,
          masterKey,
          HLS_MIME,
          bytes,
          top?.width ?? null,
          top?.height ?? null,
          Math.round(probe.durationMs),
          sha256(masterBody),
          nowIso(),
          writeHlsMetadata(metadata),
        ],
      );
      return rows
        .map((row) => ({
          packageId: readHlsMetadata(row.metadata_json)?.packageId,
          storageKey: row.storage_key,
        }))
        .filter(
          (row): row is { packageId: string; storageKey: string | null } =>
            Boolean(row.packageId) && row.packageId !== packageId,
        );
    });
    committed = true;

    const removed = new Set<string>();
    for (const old of previous) {
      if (removed.has(old.packageId)) continue;
      removed.add(old.packageId);
      // A package under `c/{contentId}/hls/` is removed only with the content
      // release. A file-prefix package whose master is a content key stays too.
      if (
        old.storageKey &&
        (isContentTreeObjectKey(old.storageKey) ||
          (await contentOwnsKey(sql, old.storageKey)))
      ) {
        continue;
      }
      // Failures are reconciled by the stale-package sweep.
      await deleteByPrefix(
        storage,
        hlsPackagePrefix(file.tenant_id, file.id, old.packageId),
      ).catch(() => undefined);
    }
    input.onProgress?.(1);
    return {
      packageId,
      bytes,
      skipped: false,
      previousPackageId: previous[0]?.packageId ?? null,
    };
  } finally {
    input.signal?.removeEventListener('abort', forwardAbort);
    if (!committed) await uploader?.stop().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
    if (!committed) {
      await deleteByPrefix(storage, prefix).catch(() => undefined);
    }
  }
}
