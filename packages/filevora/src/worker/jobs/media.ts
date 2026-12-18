import type { ResolvedConfig } from '../../config/load.js';
import { enqueueAssetDescription } from '../../descriptions/queue.js';
import { fail } from '../../errors/error.js';
import { nowIso } from '../../ids.js';
import { HLS_JOB_TYPE, hlsJobOptions } from '../../hls/job.js';
import { resolveHlsOptions } from '../../hls/options.js';
import { publishHlsPackage } from '../../hls/publish.js';
import type { Sql } from '../../metadata/sqlite.js';
import { ensureContentPlaceholder } from '../../placeholders/step.js';
import {
  type MediaTransform,
  publishAudioPreset,
  publishRecipe,
  publishVideoPreset,
} from '../../processors/ffmpeg.js';
import { publishImagePreset } from '../../processors/image.js';
import { publishMediaLibrary } from '../../processors/media-library.js';
import { findPreset } from '../../presets/catalog.js';
import {
  audioToolPresetFromPayload,
  framePresetFromPayload,
  hlsPresetFromPayload,
  hlsTransformPresetDefaults,
  pdfStillPresetFromPayload,
} from '../../presets/expand.js';
import { publishNamedPreset } from '../../presets/publish.js';
import {
  recordProcessingProgress,
  recordRunnerPid,
} from '../../queue/processing-queue.js';
import { quotaFromJobPayload } from '../../server/quota.js';
import { smartCropRunOptions } from '../../smart-crop/config.js';
import { openStorage } from '../../storage/stage.js';
import { applyAssetTransform } from '../../transform/apply.js';
import type { FileTransformOperation } from '../../transform/schema.js';
import type { StorageDriver } from '../../types/index.js';
import { commitTerminal, notifyTerminal } from '../job-terminal.js';
import {
  ensureDescription,
  fileIsTrashed,
  jobCancelled,
} from '../job-state.js';
import type { RunnableJob } from '../job-types.js';

type Storage = Awaited<ReturnType<typeof openStorage>>;

export async function runMediaJob(
  sql: Sql,
  storage: Storage,
  config: ResolvedConfig,
  job: RunnableJob,
  file: {
    id: string;
    tenant_id: string;
    detected_mime: string | null;
    original_object_key: string | null;
    preset: string | null;
    trashed_at: string | null;
    content_id: string | null;
  },
): Promise<Record<string, unknown>> {
  const data = job.data;
  const jobId = job.id;
  const signal = new AbortController().signal;
  const payload = data.payload as {
    delayMs?: number;
    transforms?: MediaTransform[];
  };
  const paths = {
    ffmpeg: config.processing.ffmpegPath,
    ffprobe: config.processing.ffprobePath,
  };
  const limits = {
    timeoutMs: config.queue.timeoutSeconds * 1000,
    maxDurationSeconds: config.processing.videoMaxDurationSeconds,
    maxHeight: config.processing.videoMaxOutputHeight,
    thumbnailWidth: config.defaults.thumbnailWidth,
  };
  const onlyFailed = data.payload.onlyFailed !== false;
  const hooks = {
    jobId: job.id ?? data.fileId,
    signal,
    onVariant: async (name: string) => {
      if (name !== 'optimized') return;
      await enqueueAssetDescription(sql, storage, config, data.fileId).catch(
        () => undefined,
      );
    },
  };
  {
    if (await fileIsTrashed(sql, data.fileId)) {
      return { skipped: true, reason: 'trashed' };
    }
    if (data.type === HLS_JOB_TYPE) {
      return await runHlsJob(sql, storage, config, job, file);
    }
    if (data.type === 'recipe') {
      const names = await publishRecipe(
        sql,
        storage,
        file,
        payload.transforms ?? [],
        paths,
        limits,
        hooks,
        onlyFailed,
      );
      if (await fileIsTrashed(sql, data.fileId)) {
        return { skipped: true, reason: 'trashed' };
      }
      await ensureDescription(sql, storage, config, data.fileId);
      await notifyTerminal(sql, config, data, 'processing.completed', jobId);
      return { variants: names, processingState: 'ready' };
    }
    if (data.type === 'transform') {
      const jobPayload = data.payload as {
        sourceFileId?: string;
        sourceKey?: string;
        mime?: string;
        operations?: FileTransformOperation[];
        ownerId?: string;
      };
      const transformQuota = quotaFromJobPayload(
        data.payload,
        config.defaults.tenantQuotaBytes,
      );
      await applyAssetTransform({
        sql,
        storage,
        ffmpeg: config.processing.ffmpegPath,
        ffprobe: config.processing.ffprobePath,
        timeoutMs: config.queue.timeoutSeconds * 1000,
        jobId: job.id ?? data.fileId,
        sourceId: jobPayload.sourceFileId ?? data.fileId,
        targetId: data.fileId,
        tenantId: data.tenantId,
        mime: jobPayload.mime ?? file.detected_mime ?? '',
        sourceKey: jobPayload.sourceKey ?? file.original_object_key ?? '',
        operations: jobPayload.operations ?? [],
        exif: config.safety.exif,
        ...(config.safety.scanner ? { scanner: config.safety.scanner } : {}),
        quota: transformQuota,
        ownerId:
          typeof jobPayload.ownerId === 'string'
            ? jobPayload.ownerId
            : data.tenantId,
      });
      if (await fileIsTrashed(sql, data.fileId)) {
        return { skipped: true, reason: 'trashed' };
      }
      await ensureDescription(sql, storage, config, data.fileId);
      await republishTransformedImage(sql, storage, config, data.fileId, {
        ffmpeg: paths.ffmpeg,
        ffprobe: paths.ffprobe,
        timeoutMs: limits.timeoutMs,
        thumbnailWidth: limits.thumbnailWidth,
      });
      await notifyTerminal(sql, config, data, 'transform.completed', jobId);
      return { variants: ['_original'], processingState: 'ready' };
    }
    if (data.type === 'preset') {
      if (
        data.payload.smartCropOnly === true &&
        data.payload.placeholdersOnly === true
      ) {
        throw fail('INVALID_CONFIG', {
          message: 'smartCropOnly cannot be combined with placeholdersOnly.',
        });
      }
      if (data.payload.smartCropOnly === true) {
        const { publishSmartCropOnly } =
          await import('../../smart-crop/only.js');
        const names = await publishSmartCropOnly({
          sql,
          storage,
          config,
          file,
          onlyFailed,
        });
        if (await fileIsTrashed(sql, data.fileId)) {
          return { skipped: true, reason: 'trashed' };
        }
        await sql.run(
          `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ? AND trashed_at IS NULL`,
          [nowIso(), data.fileId],
        );
        await notifyTerminal(sql, config, data, 'processing.completed', jobId);
        return { variants: names, processingState: 'ready' };
      }
      if (data.payload.placeholdersOnly === true) {
        const { backfillPlaceholderForFile } =
          await import('../../placeholders/backfill.js');
        await backfillPlaceholderForFile({
          sql,
          storage,
          config,
          file,
          paths,
          timeoutMs: limits.timeoutMs,
        }).catch(() => undefined);
        if (await fileIsTrashed(sql, data.fileId)) {
          return { skipped: true, reason: 'trashed' };
        }
        await notifyTerminal(sql, config, data, 'processing.completed', jobId);
        return { variants: [], processingState: 'ready' };
      }
      await ensureContentPlaceholder({
        sql,
        storage,
        config,
        file,
        paths,
        timeoutMs: limits.timeoutMs,
      }).catch(() => undefined);
      const requested =
        typeof data.payload.preset === 'string'
          ? data.payload.preset
          : file.preset || 'web-optimized';
      const named =
        hlsPresetFromPayload(requested, data.payload.outputs) ??
        framePresetFromPayload(requested, data.payload.outputs) ??
        pdfStillPresetFromPayload(requested, data.payload.outputs) ??
        audioToolPresetFromPayload(requested, data.payload.outputs) ??
        findPreset(requested, config.presets, config.defaults.thumbnailWidth) ??
        // Reprocess after a lone video.hls transform (no outputs on the job).
        (data.payload.outputs === undefined
          ? hlsTransformPresetDefaults(requested)
          : undefined);
      if (!named) {
        throw fail('TRANSFORM_REJECTED', {
          message: `Unknown preset "${requested}".`,
          context: {
            field: 'preset',
            reason: `Unknown preset "${requested}".`,
          },
        });
      }
      if (named.name === 'media-library') {
        const names = await publishMediaLibrary(
          sql,
          storage,
          file,
          paths,
          {
            timeoutMs: limits.timeoutMs,
            maxPixels: config.processing.imageMaxPixels,
          },
          onlyFailed,
          config,
          smartCropRunOptions(
            config.smartCrop,
            'media-library',
            config.descriptions.enabled,
          ),
        );
        if (await fileIsTrashed(sql, data.fileId)) {
          return { skipped: true, reason: 'trashed' };
        }
        await ensureDescription(sql, storage, config, data.fileId);
        await notifyTerminal(sql, config, data, 'processing.completed', jobId);
        return { variants: names, processingState: 'ready' };
      }
      if (named.delivery !== 'legacy') {
        const names = await publishNamedPreset({
          sql,
          storage,
          file,
          preset: named,
          exif: config.safety.exif,
          ffmpeg: paths.ffmpeg,
          ffprobe: paths.ffprobe,
          timeoutMs: limits.timeoutMs,
          jobId: job.id ?? data.fileId,
          maxPixels: config.processing.imageMaxPixels,
          maxHeight: limits.maxHeight,
          onlyFailed,
          ...(signal ? { signal } : {}),
          hls: config.hls,
          maxDurationSeconds: limits.maxDurationSeconds,
          tempDir: config.processing.tempDir,
          placeholders: config,
        });
        if (await fileIsTrashed(sql, data.fileId)) {
          return { skipped: true, reason: 'trashed' };
        }
        await ensureDescription(sql, storage, config, data.fileId);
        await notifyTerminal(sql, config, data, 'processing.completed', jobId);
        return { variants: names, processingState: 'ready' };
      }
      if (file.detected_mime?.startsWith('image/')) {
        const names = await publishImagePreset(
          sql,
          storage,
          file,
          config.processing.imageMaxPixels,
          config.safety.exif,
          config.defaults.thumbnailWidth,
          async (name) => {
            if (name !== 'optimized') return;
            await enqueueAssetDescription(
              sql,
              storage,
              config,
              data.fileId,
            ).catch(() => undefined);
          },
          onlyFailed,
          config,
          smartCropRunOptions(
            config.smartCrop,
            'web-optimized',
            config.descriptions.enabled,
          ),
        );
        if (await fileIsTrashed(sql, data.fileId)) {
          return { skipped: true, reason: 'trashed' };
        }
        await ensureDescription(sql, storage, config, data.fileId);
        await notifyTerminal(sql, config, data, 'processing.completed', jobId);
        return { variants: names, processingState: 'ready' };
      }
      if (file.detected_mime?.startsWith('video/')) {
        const names = await publishVideoPreset(
          sql,
          storage,
          file,
          paths,
          limits,
          hooks,
          onlyFailed,
        );
        if (await fileIsTrashed(sql, data.fileId)) {
          return { skipped: true, reason: 'trashed' };
        }
        await ensureDescription(sql, storage, config, data.fileId);
        await notifyTerminal(sql, config, data, 'processing.completed', jobId);
        return { variants: names, processingState: 'ready' };
      }
      if (file.detected_mime?.startsWith('audio/')) {
        const names = await publishAudioPreset(
          sql,
          storage,
          file,
          paths,
          limits,
          hooks,
          onlyFailed,
        );
        if (await fileIsTrashed(sql, data.fileId)) {
          return { skipped: true, reason: 'trashed' };
        }
        await ensureDescription(sql, storage, config, data.fileId);
        await notifyTerminal(sql, config, data, 'processing.completed', jobId);
        return { variants: names, processingState: 'ready' };
      }
      throw fail('PROCESSOR_UNAVAILABLE', {
        message: 'No processor is registered for this file type.',
      });
    }
    throw fail('INVALID_RECIPE', {
      message: `Unknown job type ${data.type}.`,
    });
  }
}

/**
 * @experimental Job type `hls` (ADR 0030): encode and publish one HLS package
 * next to the file's other versions. Progress goes to the same Redis hash as
 * every processing job (SSE and polling), at most every 2% or 2 s. Cancel and
 * trash stop FFmpeg through the recorded pid; the publish is also aborted and
 * re-checks the job row inside its switch transaction, so a package finished
 * after a cancel never replaces the previous one.
 */
async function runHlsJob(
  sql: Sql,
  storage: StorageDriver,
  config: ResolvedConfig,
  job: RunnableJob,
  file: {
    id: string;
    tenant_id: string;
    detected_mime: string | null;
    original_object_key: string | null;
    preset: string | null;
  },
): Promise<Record<string, unknown>> {
  const data = job.data;
  const jobId = job.id;
  const runner = jobId ?? data.fileId;
  if (!file.detected_mime?.startsWith('video/')) {
    throw fail('HLS_UNSUPPORTED_SOURCE', {
      message: 'HLS output needs a video file.',
    });
  }
  // Payloads come from Redis and the database: validated again here.
  const { recipeId, options } = hlsJobOptions(
    data.payload,
    file.preset,
    config.presets,
  );
  const started = Date.now();
  let lastRatio = -1;
  let lastAt = 0;
  // Writes run one after another, so readers never see a ratio go back.
  let writes: Promise<void> = Promise.resolve();
  const record = (ratio: number) => {
    writes = writes
      .then(() => recordProcessingProgress(data.fileId, ratio, started))
      .catch(() => undefined);
    return writes;
  };
  const onProgress = (ratio: number) => {
    const now = Date.now();
    if (ratio < 1 && ratio - lastRatio < 0.02 && now - lastAt < 2000) return;
    lastRatio = ratio;
    lastAt = now;
    void record(ratio);
  };
  // A reprocess must not show the previous run's 100%.
  await record(0);
  const stopped = async (): Promise<boolean> =>
    (jobId !== undefined && (await jobCancelled(sql, jobId))) ||
    (await fileIsTrashed(sql, data.fileId));
  const stop = new AbortController();
  const watch = setInterval(() => {
    void stopped()
      .then((yes) => {
        if (yes) stop.abort();
      })
      .catch(() => undefined);
  }, 500);
  let published: Awaited<ReturnType<typeof publishHlsPackage>>;
  try {
    published = await publishHlsPackage({
      sql,
      storage,
      file: {
        id: file.id,
        tenant_id: file.tenant_id,
        detected_mime: file.detected_mime,
        original_object_key: file.original_object_key,
      },
      options: resolveHlsOptions(options, config.hls),
      recipeId,
      ffmpeg: config.processing.ffmpegPath,
      ffprobe: config.processing.ffprobePath,
      timeoutMs: config.queue.timeoutSeconds * 1000,
      maxDurationSeconds: config.processing.videoMaxDurationSeconds,
      maxOutputHeight: config.processing.videoMaxOutputHeight,
      jobId: runner,
      signal: stop.signal,
      onlyFailed: data.payload.onlyFailed !== false,
      onProgress,
      onPid: (pid) => void recordRunnerPid(runner, pid).catch(() => undefined),
      beforeSwitch: async () => {
        if (jobId !== undefined && (await jobCancelled(sql, jobId))) {
          throw fail('CANCELLED');
        }
      },
      ...(config.processing.tempDir
        ? { tempDir: config.processing.tempDir }
        : {}),
    });
  } finally {
    clearInterval(watch);
    await writes;
    await recordRunnerPid(runner, null).catch(() => undefined);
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
  await record(1);
  await ensureDescription(sql, storage, config, data.fileId);
  return {
    variants: ['hls'],
    packageId: published.packageId,
    skipped: published.skipped,
    processingState: 'ready',
  };
}

/**
 * Image crop and resize replace the pixels, so the preset runs again in this
 * same job. Counterparts and smart rows are rewritten. Other types stay as
 * the transform left them.
 */
async function republishTransformedImage(
  sql: Sql,
  storage: StorageDriver,
  config: ResolvedConfig,
  fileId: string,
  limits: {
    ffmpeg: string;
    ffprobe: string;
    timeoutMs: number;
    thumbnailWidth: number;
  },
): Promise<void> {
  const file = await sql.get<{
    id: string;
    tenant_id: string;
    detected_mime: string | null;
    original_object_key: string | null;
    preset: string | null;
    content_id: string | null;
  }>(
    `SELECT id, tenant_id, detected_mime, original_object_key, preset, content_id
     FROM files WHERE id = ?`,
    [fileId],
  );
  if (!file?.detected_mime?.startsWith('image/')) return;
  if (!file.original_object_key) return;
  const preset = file.preset || config.defaults.preset || 'web-optimized';
  if (preset === 'media-library') {
    await publishMediaLibrary(
      sql,
      storage,
      file,
      { ffmpeg: limits.ffmpeg, ffprobe: limits.ffprobe },
      {
        timeoutMs: limits.timeoutMs,
        maxPixels: config.processing.imageMaxPixels,
      },
      false,
      config,
      smartCropRunOptions(
        config.smartCrop,
        'media-library',
        config.descriptions.enabled,
      ),
    );
    return;
  }
  await publishImagePreset(
    sql,
    storage,
    file,
    config.processing.imageMaxPixels,
    config.safety.exif,
    limits.thumbnailWidth,
    undefined,
    false,
    config,
    smartCropRunOptions(
      config.smartCrop,
      'web-optimized',
      config.descriptions.enabled,
    ),
  );
}
