import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ResolvedConfig } from '../config/load.js';
import { displaySize } from '../hls/ladder.js';
import { frameOffsetMs } from '../processors/frames.js';
import {
  probeMedia,
  runFfmpeg,
  type FfmpegOperation,
} from '../processors/ffmpeg.js';
import { loadSharp, pngFromHeic } from '../processors/sharp-shared.js';
import { renderPdfFirstPage } from '../processors/pdf-preview.js';
import { traceStep } from '../telemetry/index.js';
import { blurHashComponentCounts, rgbaToBlurHash } from './blurhash.js';
import { dominantColorFromRgba } from './dominant.js';
import { paletteFromRgba } from './palette.js';
import { rgbaToThumbHash, thumbHashBytesToBase64 } from './thumbhash.js';
import type { Placeholder, PlaceholderSource } from './types.js';

const PLACEHOLDER_MAX_DIMENSION = 100;

/** Display dimensions from Sharp metadata before EXIF auto-orient is applied. */
function orientedDisplaySize(
  width: number,
  height: number,
  orientation?: number,
): { width: number; height: number } {
  const o = orientation ?? 1;
  if (o >= 5 && o <= 8) return { width: height, height: width };
  return { width, height };
}

export type ComputePlaceholderInput = {
  placeholders: ResolvedConfig['placeholders'];
  maxPixels: number;
  mime: string | null;
  /** Local path to the original bytes (image, video, or PDF). */
  sourcePath: string;
  ffmpeg?: string;
  ffprobe?: string;
  timeoutMs?: number;
  /** First-page PNG from normalize or `page-1` variant when `placeholders.pdf` is `existing`. */
  existingPage1Png?: Buffer | null;
};

export function displayAspectRatio(width: number, height: number): number {
  if (width <= 0 || height <= 0) return 1;
  return Math.round((width / height) * 10_000) / 10_000;
}

/** Build placeholder metadata from a tiny RGBA buffer (≤100×100). Never throws. */
export function placeholderFromRgba(input: {
  displayWidth: number;
  displayHeight: number;
  rgbaWidth: number;
  rgbaHeight: number;
  rgba: Uint8Array | Uint8ClampedArray;
  source: PlaceholderSource;
  placeholders: ResolvedConfig['placeholders'];
}): Placeholder | null {
  try {
    const {
      displayWidth,
      displayHeight,
      rgbaWidth,
      rgbaHeight,
      rgba,
      source,
      placeholders,
    } = input;
    if (
      displayWidth <= 0 ||
      displayHeight <= 0 ||
      rgbaWidth <= 0 ||
      rgbaHeight <= 0
    ) {
      return null;
    }
    const base: Placeholder = {
      v: 1,
      width: displayWidth,
      height: displayHeight,
      aspectRatio: displayAspectRatio(displayWidth, displayHeight),
      source,
    };
    if (placeholders.formats.includes('thumbhash')) {
      const hash = rgbaToThumbHash(rgbaWidth, rgbaHeight, rgba);
      base.thumbhash = thumbHashBytesToBase64(hash);
    }
    if (placeholders.formats.includes('blurhash')) {
      const { numX, numY } = blurHashComponentCounts(rgbaWidth, rgbaHeight);
      base.blurhash = rgbaToBlurHash(rgbaWidth, rgbaHeight, rgba, numX, numY);
    }
    if (placeholders.dominantColor) {
      const color = dominantColorFromRgba(rgbaWidth, rgbaHeight, rgba);
      if (color) {
        base.dominantColor = color.dominantColor;
        base.isDark = color.isDark;
        base.textColor = color.textColor;
      }
    }
    if (placeholders.palette) {
      const palette = paletteFromRgba(rgbaWidth, rgbaHeight, rgba);
      if (palette.length > 0) base.palette = palette;
    }
    return base;
  } catch {
    return null;
  }
}

/** Rasterize a still image file for placeholder encoders (thumbnail / poster backfill). */
export async function computePlaceholderFromExistingImage(input: {
  placeholders: ResolvedConfig['placeholders'];
  maxPixels: number;
  sourcePath: string;
  source: PlaceholderSource;
  displayWidth?: number | null;
  displayHeight?: number | null;
}): Promise<Placeholder | null> {
  const raster = await rasterFromSharpPath({
    sourcePath: input.sourcePath,
    maxPixels: input.maxPixels,
  });
  if (!raster) return null;
  const displayWidth =
    input.displayWidth && input.displayWidth > 0
      ? input.displayWidth
      : raster.displayWidth;
  const displayHeight =
    input.displayHeight && input.displayHeight > 0
      ? input.displayHeight
      : raster.displayHeight;
  return placeholderFromRgba({
    displayWidth,
    displayHeight,
    rgbaWidth: raster.rgbaWidth,
    rgbaHeight: raster.rgbaHeight,
    rgba: raster.rgba,
    source: input.source,
    placeholders: input.placeholders,
  });
}

async function rasterFromSharpPath(input: {
  sourcePath: string;
  maxPixels: number;
}): Promise<{
  displayWidth: number;
  displayHeight: number;
  rgbaWidth: number;
  rgbaHeight: number;
  rgba: Uint8Array;
} | null> {
  const sharp = await loadSharp();
  const heic = await pngFromHeic(sharp, input.sourcePath);
  try {
    const rawMeta = await sharp(heic.path, {
      limitInputPixels: input.maxPixels,
    }).metadata();
    const display = orientedDisplaySize(
      rawMeta.width ?? 0,
      rawMeta.height ?? 0,
      rawMeta.orientation,
    );
    const displayW = display.width;
    const displayH = display.height;
    if (displayW <= 0 || displayH <= 0) return null;
    const { data, info } = await traceStep(
      'sharp',
      'filevora.processing.sharp',
      {},
      () =>
        sharp(heic.path, {
          limitInputPixels: input.maxPixels,
          animated: true,
          page: 0,
        })
          .rotate()
          .resize(PLACEHOLDER_MAX_DIMENSION, PLACEHOLDER_MAX_DIMENSION, {
            fit: 'inside',
            withoutEnlargement: true,
          })
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true }),
    );
    const rgbaWidth = info.width ?? 0;
    const rgbaHeight = info.height ?? 0;
    if (rgbaWidth <= 0 || rgbaHeight <= 0) return null;
    return {
      displayWidth: displayW,
      displayHeight: displayH,
      rgbaWidth,
      rgbaHeight,
      rgba: new Uint8Array(data),
    };
  } catch {
    return null;
  } finally {
    heic.cleanup();
  }
}

async function rasterFromImageBuffer(input: {
  png: Buffer;
  maxPixels: number;
  displayWidth: number;
  displayHeight: number;
}): Promise<{
  displayWidth: number;
  displayHeight: number;
  rgbaWidth: number;
  rgbaHeight: number;
  rgba: Uint8Array;
} | null> {
  const sharp = await loadSharp();
  try {
    const { data, info } = await traceStep(
      'sharp',
      'filevora.processing.sharp',
      {},
      () =>
        sharp(input.png, { limitInputPixels: input.maxPixels })
          .rotate()
          .resize(PLACEHOLDER_MAX_DIMENSION, PLACEHOLDER_MAX_DIMENSION, {
            fit: 'inside',
            withoutEnlargement: true,
          })
          .ensureAlpha()
          .raw()
          .toBuffer({ resolveWithObject: true }),
    );
    const rgbaWidth = info.width ?? 0;
    const rgbaHeight = info.height ?? 0;
    if (rgbaWidth <= 0 || rgbaHeight <= 0) return null;
    return {
      displayWidth: input.displayWidth,
      displayHeight: input.displayHeight,
      rgbaWidth,
      rgbaHeight,
      rgba: new Uint8Array(data),
    };
  } catch {
    return null;
  }
}

async function extractVideoPosterPng(input: {
  sourcePath: string;
  ffmpeg: string;
  ffprobe: string;
  timeoutMs: number;
}): Promise<Buffer | null> {
  const probe = await probeMedia(
    input.ffprobe,
    input.sourcePath,
    input.timeoutMs,
  );
  const atMs = frameOffsetMs({ durationMs: probe.durationMs, atMs: 0 });
  const work = mkdtempSync(path.join(tmpdir(), 'filevora-ph-video-'));
  const file = path.join(work, 'frame.png');
  const args = (offsetMs: number) => [
    '-y',
    '-ss',
    String(offsetMs / 1000),
    '-i',
    input.sourcePath,
    '-frames:v',
    '1',
    file,
  ];
  const options = {
    timeoutMs: input.timeoutMs,
    operation: 'poster' as FfmpegOperation,
  };
  try {
    try {
      await runFfmpeg(input.ffmpeg, args(atMs), options);
    } catch {
      if (atMs === 0) return null;
      await runFfmpeg(input.ffmpeg, args(0), options);
    }
    return readFileSync(file);
  } catch {
    return null;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Compute placeholder metadata for supported kinds. Returns null when disabled,
 * unsupported, or on any encoder / IO failure (never throws to callers).
 */
export async function computePlaceholder(
  input: ComputePlaceholderInput,
): Promise<Placeholder | null> {
  if (!input.placeholders.enabled) return null;
  const mime = input.mime ?? '';
  try {
    if (mime.startsWith('image/')) {
      const raster = await rasterFromSharpPath({
        sourcePath: input.sourcePath,
        maxPixels: input.maxPixels,
      });
      if (!raster) return null;
      return placeholderFromRgba({
        displayWidth: raster.displayWidth,
        displayHeight: raster.displayHeight,
        rgbaWidth: raster.rgbaWidth,
        rgbaHeight: raster.rgbaHeight,
        rgba: raster.rgba,
        source: 'original',
        placeholders: input.placeholders,
      });
    }
    if (mime.startsWith('video/')) {
      if (!input.ffmpeg || !input.ffprobe || !input.timeoutMs) return null;
      const probe = await probeMedia(
        input.ffprobe,
        input.sourcePath,
        input.timeoutMs,
      );
      if ((probe.width ?? 0) <= 0 || (probe.height ?? 0) <= 0) return null;
      const display = displaySize({
        width: probe.width!,
        height: probe.height!,
        rotation: probe.rotation,
      });
      const png = await extractVideoPosterPng({
        sourcePath: input.sourcePath,
        ffmpeg: input.ffmpeg,
        ffprobe: input.ffprobe,
        timeoutMs: input.timeoutMs,
      });
      if (!png) return null;
      const raster = await rasterFromImageBuffer({
        png,
        maxPixels: input.maxPixels,
        displayWidth: display.width,
        displayHeight: display.height,
      });
      if (!raster) return null;
      return placeholderFromRgba({
        displayWidth: raster.displayWidth,
        displayHeight: raster.displayHeight,
        rgbaWidth: raster.rgbaWidth,
        rgbaHeight: raster.rgbaHeight,
        rgba: raster.rgba,
        source: 'poster',
        placeholders: input.placeholders,
      });
    }
    if (mime === 'application/pdf') {
      if (input.placeholders.pdf === 'off') return null;
      let page1 = input.existingPage1Png ?? null;
      if (!page1 && input.placeholders.pdf === 'render') {
        const bytes = readFileSync(input.sourcePath);
        const rendered = await renderPdfFirstPage(bytes);
        if (rendered.available) page1 = rendered.png;
      }
      if (!page1) return null;
      const sharp = await loadSharp();
      const pdfMeta = await sharp(page1).rotate().metadata();
      const displayWidth = pdfMeta.width ?? page1.readUInt32BE(16);
      const displayHeight = pdfMeta.height ?? page1.readUInt32BE(20);
      const raster = await rasterFromImageBuffer({
        png: page1,
        maxPixels: input.maxPixels,
        displayWidth,
        displayHeight,
      });
      if (!raster) return null;
      return placeholderFromRgba({
        displayWidth: raster.displayWidth,
        displayHeight: raster.displayHeight,
        rgbaWidth: raster.rgbaWidth,
        rgbaHeight: raster.rgbaHeight,
        rgba: raster.rgba,
        source: 'pdf-page',
        placeholders: input.placeholders,
      });
    }
    return null;
  } catch {
    return null;
  }
}
