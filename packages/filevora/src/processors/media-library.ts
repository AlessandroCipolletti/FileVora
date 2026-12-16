import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fail } from '../errors/error.js';
import { nowIso } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import type { ResolvedConfig } from '../config/load.js';
import { ensureContentPlaceholder } from '../placeholders/step.js';
import type { StorageDriver } from '../types/index.js';
import { materialize } from '../storage/stage.js';
import { traceStep } from '../telemetry/index.js';
import { isAudioOnlyProbe, probeMedia, runFfmpeg } from './ffmpeg.js';
import { loadSharp, pngFromHeic } from './image.js';
import { writeContentAwareVariant } from '../server/content-variant.js';
import {
  resolvedEventConfig,
  runSmartCropVersions,
} from '../smart-crop/run.js';
import type { SmartCropRunOptions } from '../smart-crop/run.js';
import { claimVariantWrite } from './variant-slot.js';

const IMAGE_HD = 5000;
const IMAGE_STD = 2500;
const IMAGE_SD = 640;
const VIDEO_HD = 3840;
const VIDEO_STD = 1920;
const VIDEO_SD = 640;

interface MediaFile {
  id: string;
  tenant_id: string;
  detected_mime: string | null;
  original_object_key: string | null;
  content_id?: string | null;
}

/**
 * Boostrad variant ladder. Version names are HD/STD/SD (and video extras),
 * not the older web-optimized thumbnail/optimized/hd names.
 */
export async function publishMediaLibrary(
  sql: Sql,
  storage: StorageDriver,
  file: MediaFile,
  paths: { ffmpeg: string; ffprobe: string },
  limits: { timeoutMs: number; maxPixels: number },
  onlyFailed = true,
  placeholder?: Pick<ResolvedConfig, 'placeholders' | 'processing'>,
  smartCrop?: SmartCropRunOptions,
): Promise<string[]> {
  if (!file.original_object_key) throw fail('NOT_FOUND');
  const mime = file.detected_mime ?? '';
  if (placeholder && (mime.startsWith('image/') || mime.startsWith('video/'))) {
    await ensureContentPlaceholder({
      sql,
      storage,
      config: placeholder,
      file,
      paths,
      timeoutMs: limits.timeoutMs,
    }).catch(() => undefined);
  }
  if (mime.startsWith('image/')) {
    return publishImages(
      sql,
      storage,
      file,
      limits.maxPixels,
      onlyFailed,
      smartCrop,
      resolvedEventConfig(placeholder),
    );
  }
  if (mime.startsWith('audio/')) {
    return publishAudio(
      sql,
      storage,
      file,
      paths,
      limits.timeoutMs,
      onlyFailed,
    );
  }
  if (mime.startsWith('video/')) {
    return publishVideo(
      sql,
      storage,
      file,
      paths,
      limits.timeoutMs,
      onlyFailed,
    );
  }
  throw fail('TRANSFORM_REJECTED', {
    message: `media-library does not apply to ${mime || 'this file'}.`,
  });
}

async function storeVariant(
  sql: Sql,
  storage: StorageDriver,
  file: MediaFile,
  input: {
    name: string;
    body: Buffer;
    mime: string;
    extension: string;
    width?: number;
    height?: number;
    durationMs?: number;
    onlyFailed?: boolean;
  },
): Promise<void> {
  const write = await claimVariantWrite(sql, {
    fileId: file.id,
    name: input.name,
    recipeId: 'media-library',
    onlyFailed: input.onlyFailed,
  });
  if (!write) return;
  await writeContentAwareVariant(sql, storage, {
    file,
    presetName: 'media-library',
    version: input.name,
    body: Buffer.from(input.body),
    mime: input.mime,
    extension: input.extension,
    width: input.width,
    height: input.height,
    durationMs: input.durationMs,
  });
}

/**
 * One still for an HD, STD, or SD target, and for that target's `-smart` twin.
 * Animated GIF and WebP encode the first frame Sharp decodes. The twin calls
 * this same function, so it crops that frame. `extract` is applied after
 * rotate, in oriented pixels. Omit it for the full frame.
 */
export async function encodeMediaLibraryImage(
  sharp: Awaited<ReturnType<typeof loadSharp>>,
  inputPath: string,
  maxPixels: number,
  target: { name: string; max: number; format: 'png' | 'webp' },
  frame: { width: number; height: number },
  extract?: { left: number; top: number; width: number; height: number },
): Promise<{ body: Buffer; width?: number; height?: number }> {
  const size = fit(
    extract ? extract.width : frame.width,
    extract ? extract.height : frame.height,
    target.max,
  );
  const { body, info } = await traceStep(
    'sharp',
    'filevora.processing.sharp',
    {},
    async () => {
      let pipeline = sharp(inputPath, {
        limitInputPixels: maxPixels,
      }).rotate();
      if (extract) pipeline = pipeline.extract(extract);
      pipeline = pipeline.resize({
        width: size.w,
        height: size.h,
        fit: 'inside',
        withoutEnlargement: true,
      });
      const output =
        target.format === 'png'
          ? await pipeline
              .png({ compressionLevel: 9, adaptiveFiltering: true })
              .toBuffer()
          : await pipeline.webp({ quality: 90 }).toBuffer();
      return { body: output, info: await sharp(output).metadata() };
    },
  );
  return { body, width: info.width, height: info.height };
}

function fit(
  width: number,
  height: number,
  max: number,
): { w: number; h: number } {
  const long = Math.max(width, height);
  if (long <= max) return { w: width, h: height };
  const ratio = max / long;
  return {
    w: Math.max(1, Math.round(width * ratio)),
    h: Math.max(1, Math.round(height * ratio)),
  };
}

/** Even dimensions inside the long-edge box, matching Boostrad's scale filter. */
function scaleInside(
  width: number,
  height: number,
  box: number,
): { w: number; h: number } {
  if (width <= 0 || height <= 0) return { w: 2, h: 2 };
  const ratio = Math.min(box / width, box / height, 1);
  return {
    w: Math.max(2, Math.floor((width * ratio) / 2) * 2),
    h: Math.max(2, Math.floor((height * ratio) / 2) * 2),
  };
}

function scaleFilter(max: number): string {
  return `scale='min(${max},iw)':'min(${max},ih)':force_original_aspect_ratio=decrease,crop=trunc(iw/2)*2:trunc(ih/2)*2`;
}

function frameArgs(input: string, output: string, max: number): string[] {
  const decode = input.toLowerCase().endsWith('.webm')
    ? ['-c:v', 'libvpx-vp9']
    : [];
  return [
    '-y',
    ...decode,
    '-i',
    input,
    '-frames:v',
    '1',
    '-vf',
    `scale='min(${max},iw)':'min(${max},ih)':force_original_aspect_ratio=decrease`,
    '-pix_fmt',
    'rgba',
    output,
  ];
}

async function extractFrame(
  ffmpeg: string,
  input: string,
  output: string,
  max: number,
  timeoutMs: number,
): Promise<void> {
  await runFfmpeg(ffmpeg, frameArgs(input, output, max), {
    timeoutMs,
    operation: 'frames',
  });
}

/** ffprobe often misses VP9 alpha. One decoded pixel below opaque is enough. */
async function frameHasTransparency(
  ffmpeg: string,
  input: string,
  work: string,
  timeoutMs: number,
): Promise<boolean> {
  const sample = path.join(work, 'alpha-probe.png');
  try {
    await extractFrame(ffmpeg, input, sample, 512, timeoutMs);
    const sharp = await loadSharp();
    const { data, info } = await traceStep(
      'sharp',
      'filevora.processing.sharp',
      {},
      () =>
        sharp(sample).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
    );
    if (info.channels < 4) return false;
    for (let i = 3; i < data.length; i += info.channels) {
      if ((data[i] ?? 255) < 255) return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function publishImages(
  sql: Sql,
  storage: StorageDriver,
  file: MediaFile,
  maxPixels: number,
  onlyFailed = true,
  smartCrop?: SmartCropRunOptions,
  eventConfig?: ResolvedConfig,
): Promise<string[]> {
  const sharp = await loadSharp();
  const local = await materialize(storage, file.original_object_key!);
  const prepared = await pngFromHeic(sharp, local.path);
  try {
    const meta = await sharp(prepared.path, {
      limitInputPixels: maxPixels,
    }).metadata();
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    if (!width || !height || width * height > maxPixels) {
      throw fail('INVALID_RECIPE', {
        message: 'The image exceeds the pixel limit.',
      });
    }
    const targets = [
      { name: 'HD', max: IMAGE_HD, format: 'png' as const },
      { name: 'STD', max: IMAGE_STD, format: 'webp' as const },
      { name: 'SD', max: IMAGE_SD, format: 'webp' as const },
    ];
    const frame = { width, height };
    const names: string[] = [];
    for (const target of targets) {
      const encoded = await encodeMediaLibraryImage(
        sharp,
        prepared.path,
        maxPixels,
        target,
        frame,
      );
      await storeVariant(sql, storage, file, {
        onlyFailed,
        name: target.name,
        body: encoded.body,
        mime: target.format === 'png' ? 'image/png' : 'image/webp',
        extension: target.format,
        width: encoded.width,
        height: encoded.height,
      });
      names.push(target.name);
    }
    await sql.run(
      `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ?`,
      [nowIso(), file.id],
    );
    if (smartCrop?.enabled) {
      try {
        const selected = targets.filter((target) =>
          smartCrop.versions.includes(target.name),
        );
        const result = await runSmartCropVersions({
          sql,
          storage,
          file,
          presetName: 'media-library',
          inputPath: prepared.path,
          sharp,
          options: smartCrop,
          onlyFailed,
          ...(eventConfig ? { eventConfig } : {}),
          targets: selected.map((target) => ({
            name: target.name,
            mime: target.format === 'png' ? 'image/png' : 'image/webp',
            extension: target.format,
            ...(target.name === 'SD' ? { sdMaxLong: IMAGE_SD } : {}),
          })),
          encode: (name, extract) => {
            const target = targets.find((item) => item.name === name);
            if (!target) return Promise.resolve(null);
            return encodeMediaLibraryImage(
              sharp,
              prepared.path,
              maxPixels,
              target,
              frame,
              extract,
            );
          },
        });
        if ('names' in result) names.push(...result.names);
      } catch {
        // A smart-crop failure must not fail the file or its counterparts.
      }
    }
    return names;
  } finally {
    prepared.cleanup();
    await local.cleanup();
  }
}

async function publishAudio(
  sql: Sql,
  storage: StorageDriver,
  file: MediaFile,
  paths: { ffmpeg: string; ffprobe: string },
  timeoutMs: number,
  onlyFailed = true,
): Promise<string[]> {
  const local = await materialize(storage, file.original_object_key!);
  const work = mkdtempSync(path.join(tmpdir(), 'filevora-library-audio-'));
  try {
    const names: string[] = [];
    for (const target of [
      { name: 'HD', bitrate: '320k' },
      { name: 'SD', bitrate: '128k' },
    ]) {
      const output = path.join(work, `${target.name}.mp3`);
      await runFfmpeg(
        paths.ffmpeg,
        [
          '-y',
          '-i',
          local.path,
          '-vn',
          '-codec:a',
          'libmp3lame',
          '-b:a',
          target.bitrate,
          output,
        ],
        { timeoutMs, operation: 'audio' },
      );
      const body = readFileSync(output);
      const probed = await probeMedia(paths.ffprobe, output, timeoutMs);
      await storeVariant(sql, storage, file, {
        onlyFailed,
        name: target.name,
        body,
        mime: 'audio/mpeg',
        extension: 'mp3',
        durationMs: probed.durationMs,
      });
      names.push(target.name);
    }
    await sql.run(
      `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ?`,
      [nowIso(), file.id],
    );
    return names;
  } finally {
    rmSync(work, { recursive: true, force: true });
    await local.cleanup();
  }
}

async function publishVideo(
  sql: Sql,
  storage: StorageDriver,
  file: MediaFile,
  paths: { ffmpeg: string; ffprobe: string },
  timeoutMs: number,
  onlyFailed = true,
): Promise<string[]> {
  const local = await materialize(storage, file.original_object_key!);
  const work = mkdtempSync(path.join(tmpdir(), 'filevora-library-video-'));
  try {
    const probe = await probeMedia(paths.ffprobe, local.path, timeoutMs);
    if (isAudioOnlyProbe(probe)) {
      await sql.run(
        'UPDATE files SET detected_mime = ?, updated_at = ? WHERE id = ?',
        ['audio/webm', nowIso(), file.id],
      );
      return publishAudio(
        sql,
        storage,
        { ...file, detected_mime: 'audio/webm' },
        paths,
        timeoutMs,
        onlyFailed,
      );
    }
    const width = probe.width ?? 0;
    const height = probe.height ?? 0;
    const hasAudio = Boolean(probe.audioCodec);
    const names: string[] = [];
    const ladder = [
      { name: 'HD', max: VIDEO_HD, thumbQuality: 88 },
      { name: 'STD', max: VIDEO_STD, thumbQuality: 80 },
      { name: 'SD', max: VIDEO_SD, thumbQuality: 65 },
    ] as const;
    const hasAlpha =
      probe.hasAlpha === true ||
      (await frameHasTransparency(paths.ffmpeg, local.path, work, timeoutMs));
    for (const target of ladder) {
      const size = scaleInside(width, height, target.max);
      const output = path.join(work, `${target.name}.mp4`);
      await runFfmpeg(
        paths.ffmpeg,
        [
          '-y',
          '-i',
          local.path,
          '-vf',
          scaleFilter(target.max),
          '-c:v',
          'libx264',
          '-crf',
          '23',
          '-pix_fmt',
          'yuv420p',
          ...(hasAudio ? ['-c:a', 'aac', '-b:a', '128k'] : ['-an']),
          '-movflags',
          '+faststart',
          output,
        ],
        { timeoutMs, operation: 'transcode' },
      );
      const body = readFileSync(output);
      await storeVariant(sql, storage, file, {
        onlyFailed,
        name: target.name,
        body,
        mime: 'video/mp4',
        extension: 'mp4',
        width: size.w,
        height: size.h,
        durationMs: probe.durationMs,
      });
      names.push(target.name);
      const thumb = path.join(work, `${target.name}-thumb.png`);
      await extractFrame(
        paths.ffmpeg,
        local.path,
        thumb,
        target.max,
        timeoutMs,
      );
      const sharp = await loadSharp();
      const png = readFileSync(thumb);
      const { webp, thumbMeta } = await traceStep(
        'sharp',
        'filevora.processing.sharp',
        {},
        async () => ({
          webp: await sharp(png)
            .webp({ quality: target.thumbQuality })
            .toBuffer(),
          thumbMeta: await sharp(png).metadata(),
        }),
      );
      await storeVariant(sql, storage, file, {
        onlyFailed,
        name: `${target.name}_thumb`,
        body: webp,
        mime: 'image/webp',
        extension: 'webp',
        width: thumbMeta.width,
        height: thumbMeta.height,
      });
      names.push(`${target.name}_thumb`);
      if (hasAlpha) {
        await storeVariant(sql, storage, file, {
          onlyFailed,
          name: `${target.name}_thumb_png`,
          body: png,
          mime: 'image/png',
          extension: 'png',
          width: thumbMeta.width,
          height: thumbMeta.height,
        });
        names.push(`${target.name}_thumb_png`);
      }
    }
    if (hasAudio) {
      const audio = path.join(work, 'audio.m4a');
      await runFfmpeg(
        paths.ffmpeg,
        ['-y', '-i', local.path, '-vn', '-c:a', 'aac', '-b:a', '128k', audio],
        { timeoutMs, operation: 'audio' },
      );
      const audioBody = readFileSync(audio);
      await storeVariant(sql, storage, file, {
        onlyFailed,
        name: 'AUDIO',
        body: audioBody,
        mime: 'audio/mp4',
        extension: 'm4a',
        durationMs: probe.durationMs,
      });
      names.push('AUDIO');
    }
    if (hasAlpha) {
      for (const target of ladder) {
        const size = scaleInside(width, height, target.max);
        const output = path.join(work, `${target.name}.webm`);
        const inputArgs = local.path.toLowerCase().endsWith('.webm')
          ? ['-c:v', 'libvpx-vp9']
          : [];
        await runFfmpeg(
          paths.ffmpeg,
          [
            '-y',
            ...inputArgs,
            '-i',
            local.path,
            '-vf',
            scaleFilter(target.max),
            '-c:v',
            'libvpx-vp9',
            '-crf',
            '0',
            '-row-mt',
            '1',
            '-pix_fmt',
            'yuva420p',
            '-auto-alt-ref',
            '0',
            ...(hasAudio ? ['-c:a', 'libopus', '-b:a', '128k'] : ['-an']),
            output,
          ],
          { timeoutMs, operation: 'transcode' },
        );
        const body = readFileSync(output);
        const version = `${target.name}_T`;
        await storeVariant(sql, storage, file, {
          onlyFailed,
          name: version,
          body,
          mime: 'video/webm',
          extension: 'webm',
          width: size.w,
          height: size.h,
          durationMs: probe.durationMs,
        });
        names.push(version);
      }
    }
    await sql.run(
      `UPDATE files SET processing_state = 'ready', updated_at = ? WHERE id = ?`,
      [nowIso(), file.id],
    );
    return names;
  } finally {
    rmSync(work, { recursive: true, force: true });
    await local.cleanup();
  }
}
