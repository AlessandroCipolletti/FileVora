/**
 * Scoring, text table, and HTML contact sheet for the smart-crop benchmark.
 * The CLI entry is `smart-crop.ts`, which installs the source resolver first
 * so these `.ts` imports can load the smart-crop sources.
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { analyzeImage } from '../src/smart-crop/analyze.ts';
import { smartCropBox, type SmartCropPixelBox } from '../src/smart-crop/box.ts';
import { createAttentionDetector } from '../src/smart-crop/detectors/attention.ts';
import { createEntropyDetector } from '../src/smart-crop/detectors/entropy.ts';
import { createSmartcropDetector } from '../src/smart-crop/detectors/smartcrop.ts';
import {
  SQUARE_LN_EPS,
  chooseSmartRatio,
  type SmartCropRatioId,
  type SmartCropRatioSet,
} from '../src/smart-crop/ratio.ts';
import type {
  AnalysisImage,
  FocusDetection,
  FocusDetector,
} from '../src/smart-crop/types.ts';

export const BENCH_DETECTORS = ['smartcrop', 'attention', 'entropy'] as const;

export type BenchDetector = (typeof BENCH_DETECTORS)[number];

export type SourceOrientation = 'landscape' | 'portrait' | 'square';

const ORIENTATIONS: readonly SourceOrientation[] = [
  'landscape',
  'portrait',
  'square',
];

const RATIO_ORDER: readonly SmartCropRatioId[] = [
  '16:9',
  '9:16',
  '4:3',
  '3:4',
  '1:1',
];

/** Shared crop uses the default trim. SD does not grow the box in this bench. */
const MIN_TRIM = 0.25;

const ANALYSIS_LONG_SIDE = 512;

const KNOWN_DETECTORS = BENCH_DETECTORS.join(', ');

export type NormBox = { x: number; y: number; width: number; height: number };

export type LabeledImage = {
  file: string;
  subject: NormBox;
  tags: string[];
  path: string;
};

export type ScoreStats = {
  count: number;
  hitRate: number;
  retention: number;
  meanFocusDistance: number;
  meanMs: number;
  /** Detector returned nothing or threw. Not a centered crop. */
  misses: number;
};

export type OrientationStats = ScoreStats & {
  ratios: Partial<Record<SmartCropRatioId, ScoreStats>>;
};

export type DetectorStats = ScoreStats & {
  orientations: Record<SourceOrientation, OrientationStats>;
};

export type SmartCropBenchmarkMetrics = {
  images: number;
  sets: SmartCropRatioSet[];
  detectors: Record<string, DetectorStats>;
};

export type BenchArgs = {
  dir: string;
  sets: SmartCropRatioSet[];
  detectors: BenchDetector[];
};

type PixelRect = { x: number; y: number; width: number; height: number };

type Sample = {
  detector: BenchDetector;
  orientation: SourceOrientation;
  ratio: SmartCropRatioId;
  retention: number;
  hit: boolean;
  focusDistance: number;
  ms: number;
  missed: boolean;
};

type CropView = {
  detector: BenchDetector;
  set: SmartCropRatioSet;
  ratio: SmartCropRatioId;
  retention: number;
  hit: boolean;
  png: Buffer | null;
  missed: boolean;
};

type ImageView = {
  file: string;
  tags: string[];
  orientation: SourceOrientation;
  original: Buffer;
  crops: CropView[];
};

const DETECTOR_FACTORIES: Record<BenchDetector, () => FocusDetector> = {
  smartcrop: () => createSmartcropDetector(),
  attention: () => createAttentionDetector(),
  entropy: () => createEntropyDetector(),
};

export function defaultFixtureDir(): string {
  return path.resolve(import.meta.dirname, '../test/fixtures/smart-crop');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNormBox(value: unknown): value is NormBox {
  if (!isRecord(value)) return false;
  const { x, y, width, height } = value;
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number'
  ) {
    return false;
  }
  if (![x, y, width, height].every((item) => Number.isFinite(item)))
    return false;
  if (!(width > 0) || !(height > 0)) return false;
  return (
    x >= -1e-6 && y >= -1e-6 && x + width <= 1 + 1e-6 && y + height <= 1 + 1e-6
  );
}

function needValue(
  argv: readonly string[],
  index: number,
  flag: string,
): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`Missing value for ${flag}.`);
  }
  return value;
}

function parseDetectors(value: string): BenchDetector[] {
  const tokens = value
    .split(',')
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) {
    throw new Error(
      `Detector list is empty. Known detectors: ${KNOWN_DETECTORS}.`,
    );
  }
  const seen = new Set<string>();
  const parsed: BenchDetector[] = [];
  for (const token of tokens) {
    if (!BENCH_DETECTORS.includes(token as BenchDetector)) {
      throw new Error(
        `Unknown detector "${token}". Known detectors: ${KNOWN_DETECTORS}.`,
      );
    }
    if (seen.has(token)) {
      throw new Error(`Duplicate detector "${token}".`);
    }
    seen.add(token);
    parsed.push(token as BenchDetector);
  }
  return parsed;
}

/**
 * `--dir` defaults to the committed fixture folder. `--set` defaults to both
 * `16:9` and `4:3`. `--detectors` defaults to smartcrop, attention, entropy.
 * Unknown detector names throw. This is not the publishing config parser.
 */
export function parseBenchArgs(
  argv: readonly string[],
  cwd = process.cwd(),
): BenchArgs {
  let dir: string | undefined;
  let set: SmartCropRatioSet | undefined;
  let detectors: BenchDetector[] | undefined;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--dir') {
      dir = needValue(argv, index, '--dir');
      index += 1;
      continue;
    }
    if (arg === '--set') {
      const value = needValue(argv, index, '--set');
      index += 1;
      if (value !== '16:9' && value !== '4:3') {
        throw new Error(`Unknown ratio set "${value}". Known sets: 16:9, 4:3.`);
      }
      set = value;
      continue;
    }
    if (arg === '--detectors') {
      detectors = parseDetectors(needValue(argv, index, '--detectors'));
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument "${arg ?? ''}".`);
  }
  return {
    dir: path.resolve(cwd, dir ?? defaultFixtureDir()),
    sets: set ? [set] : ['16:9', '4:3'],
    detectors: detectors ?? [...BENCH_DETECTORS],
  };
}

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** Reads `<dir>/labels.json` and the images next to it. */
export function loadLabeledSet(dir: string): {
  dir: string;
  images: LabeledImage[];
} {
  const labelsPath = path.join(dir, 'labels.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(labelsPath, 'utf8')) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read ${labelsPath}: ${message}`, {
      cause: error,
    });
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.images)) {
    throw new Error(`${labelsPath} must be { "images": [ ... ] }.`);
  }
  if (parsed.images.length === 0) {
    throw new Error(`${labelsPath} has no images.`);
  }
  const images: LabeledImage[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < parsed.images.length; index++) {
    const entry = parsed.images[index];
    if (
      !isRecord(entry) ||
      typeof entry.file !== 'string' ||
      entry.file.length === 0
    ) {
      throw new Error(`${labelsPath} images[${index}] needs a file name.`);
    }
    if (entry.file !== path.basename(entry.file) || entry.file.includes('\\')) {
      throw new Error(
        `${labelsPath} images[${index}] file must be a name in the folder, not a path.`,
      );
    }
    if (seen.has(entry.file)) {
      throw new Error(`${labelsPath} lists ${entry.file} more than once.`);
    }
    seen.add(entry.file);
    if (!isNormBox(entry.subject)) {
      throw new Error(`${labelsPath} images[${index}] subject box is invalid.`);
    }
    if (
      !Array.isArray(entry.tags) ||
      entry.tags.some((tag) => typeof tag !== 'string')
    ) {
      throw new Error(
        `${labelsPath} images[${index}] tags must be an array of strings.`,
      );
    }
    const imagePath = path.join(dir, entry.file);
    if (!isExistingFile(imagePath)) {
      throw new Error(
        `${labelsPath} points at ${entry.file}, which is not in the folder.`,
      );
    }
    images.push({
      file: entry.file,
      subject: entry.subject,
      tags: entry.tags,
      path: imagePath,
    });
  }
  return { dir, images };
}

export function sourceOrientation(
  width: number,
  height: number,
): SourceOrientation {
  if (!(width > 0) || !(height > 0)) return 'square';
  if (Math.abs(Math.log(width / height)) < SQUARE_LN_EPS) return 'square';
  return width > height ? 'landscape' : 'portrait';
}

/** Normalized label → integer pixels. Matches the generator's round-trip. */
export function subjectPixelBox(
  subject: NormBox,
  width: number,
  height: number,
): PixelRect {
  const x = Math.round(subject.x * width);
  const y = Math.round(subject.y * height);
  const right = Math.round((subject.x + subject.width) * width);
  const bottom = Math.round((subject.y + subject.height) * height);
  return {
    x,
    y,
    width: Math.max(0, right - x),
    height: Math.max(0, bottom - y),
  };
}

function intersectionArea(a: PixelRect, b: PixelRect): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (width <= 0 || height <= 0) return 0;
  return width * height;
}

function retentionOf(crop: PixelRect, subject: PixelRect): number {
  const area = subject.width * subject.height;
  if (!(area > 0)) return 0;
  return Math.min(1, Math.max(0, intersectionArea(crop, subject) / area));
}

function focusDistanceOf(
  crop: PixelRect,
  subject: PixelRect,
  sourceWidth: number,
  sourceHeight: number,
): number {
  const diagonal = Math.hypot(sourceWidth, sourceHeight);
  if (!(diagonal > 0)) return 0;
  const dx = crop.x + crop.width / 2 - (subject.x + subject.width / 2);
  const dy = crop.y + crop.height / 2 - (subject.y + subject.height / 2);
  return Math.hypot(dx, dy) / diagonal;
}

/**
 * Detectors return normalized coordinates. `smartCropBox` takes source pixels.
 * A box detector is centered on its box. A point detector is centered on its point.
 */
function focusPixels(
  detection: FocusDetection,
  sourceWidth: number,
  sourceHeight: number,
): { x: number; y: number } {
  const box = detection.box;
  if (box && box.width > 0 && box.height > 0) {
    return {
      x: (box.x + box.width / 2) * sourceWidth,
      y: (box.y + box.height / 2) * sourceHeight,
    };
  }
  return {
    x: detection.x * sourceWidth,
    y: detection.y * sourceHeight,
  };
}

function isPixelBox(
  result: ReturnType<typeof smartCropBox>,
): result is SmartCropPixelBox {
  return !('skipped' in result);
}

function analysisRequest(
  image: AnalysisImage,
  ratio: SmartCropRatioId,
): { width: number; height: number } | null {
  const sized = smartCropBox(
    image.sourceWidth,
    image.sourceHeight,
    ratio,
    MIN_TRIM,
  );
  if (!isPixelBox(sized)) return null;
  return {
    width: Math.max(
      1,
      Math.round(sized.width * (image.width / image.sourceWidth)),
    ),
    height: Math.max(
      1,
      Math.round(sized.height * (image.height / image.sourceHeight)),
    ),
  };
}

function emptyStats(): ScoreStats {
  return {
    count: 0,
    hitRate: 0,
    retention: 0,
    meanFocusDistance: 0,
    meanMs: 0,
    misses: 0,
  };
}

function summarize(samples: readonly Sample[]): ScoreStats {
  if (samples.length === 0) return emptyStats();
  let hits = 0;
  let misses = 0;
  let retention = 0;
  let focus = 0;
  let ms = 0;
  for (const sample of samples) {
    if (sample.hit) hits += 1;
    if (sample.missed) misses += 1;
    retention += sample.retention;
    focus += sample.focusDistance;
    ms += sample.ms;
  }
  const count = samples.length;
  return {
    count,
    hitRate: hits / count,
    retention: retention / count,
    meanFocusDistance: focus / count,
    meanMs: ms / count,
    misses,
  };
}

function ratioSort(left: string, right: string): number {
  const leftIndex = RATIO_ORDER.indexOf(left as SmartCropRatioId);
  const rightIndex = RATIO_ORDER.indexOf(right as SmartCropRatioId);
  return (
    (leftIndex === -1 ? 99 : leftIndex) - (rightIndex === -1 ? 99 : rightIndex)
  );
}

function metricsFrom(
  samples: readonly Sample[],
  input: BenchArgs,
  imageCount: number,
): SmartCropBenchmarkMetrics {
  const detectors: Record<string, DetectorStats> = {};
  for (const name of input.detectors) {
    const own = samples.filter((sample) => sample.detector === name);
    const orientations = {} as Record<SourceOrientation, OrientationStats>;
    for (const orientation of ORIENTATIONS) {
      const inOrientation = own.filter(
        (sample) => sample.orientation === orientation,
      );
      const ratios: Partial<Record<SmartCropRatioId, ScoreStats>> = {};
      const ratioNames = [
        ...new Set(inOrientation.map((sample) => sample.ratio)),
      ].sort(ratioSort);
      for (const ratio of ratioNames) {
        ratios[ratio] = summarize(
          inOrientation.filter((sample) => sample.ratio === ratio),
        );
      }
      orientations[orientation] = { ...summarize(inOrientation), ratios };
    }
    detectors[name] = { ...summarize(own), orientations };
  }
  return { images: imageCount, sets: [...input.sets], detectors };
}

function padTable(rows: string[][]): string {
  const width = rows[0]?.map((_, column) =>
    Math.max(...rows.map((row) => row[column]?.length ?? 0)),
  );
  return rows
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(width?.[column] ?? cell.length))
        .join('  '),
    )
    .join('\n');
}

export function formatBenchmarkTable(
  metrics: SmartCropBenchmarkMetrics,
): string {
  const rows: string[][] = [
    [
      'detector',
      'orientation',
      'ratio',
      'n',
      'hitRate',
      'retention',
      'focusDist',
      'ms',
      'misses',
    ],
  ];
  for (const [name, detector] of Object.entries(metrics.detectors)) {
    for (const orientation of ORIENTATIONS) {
      const group = detector.orientations[orientation];
      const ratios = Object.keys(group.ratios).sort(ratioSort);
      for (const ratio of ratios) {
        const stats = group.ratios[ratio as SmartCropRatioId];
        if (!stats || stats.count === 0) continue;
        rows.push([
          name,
          orientation,
          ratio,
          String(stats.count),
          stats.hitRate.toFixed(3),
          stats.retention.toFixed(3),
          stats.meanFocusDistance.toFixed(3),
          stats.meanMs.toFixed(1),
          String(stats.misses),
        ]);
      }
    }
    rows.push([
      name,
      'all',
      'all',
      String(detector.count),
      detector.hitRate.toFixed(3),
      detector.retention.toFixed(3),
      detector.meanFocusDistance.toFixed(3),
      detector.meanMs.toFixed(1),
      String(detector.misses),
    ]);
  }
  const sets = metrics.sets.join(', ');
  const names = Object.keys(metrics.detectors).join(', ');
  return [
    `images ${metrics.images}`,
    `sets ${sets}`,
    `detectors ${names}`,
    '',
    padTable(rows),
  ].join('\n');
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function dataUrl(png: Buffer): string {
  return `data:image/png;base64,${png.toString('base64')}`;
}

async function outlinedOriginal(
  filePath: string,
  subject: PixelRect,
): Promise<Buffer> {
  const meta = await sharp(filePath).rotate().metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  const svg = `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg"><rect x="${subject.x}" y="${subject.y}" width="${subject.width}" height="${subject.height}" fill="none" stroke="#ff2d55" stroke-width="3"/></svg>`;
  return sharp(filePath)
    .rotate()
    .composite([{ input: Buffer.from(svg) }])
    .png()
    .toBuffer();
}

async function cropPng(
  filePath: string,
  crop: SmartCropPixelBox,
): Promise<Buffer> {
  return sharp(filePath)
    .rotate()
    .extract({
      left: crop.x,
      top: crop.y,
      width: crop.width,
      height: crop.height,
    })
    .png()
    .toBuffer();
}

function renderHtml(
  views: readonly ImageView[],
  metrics: SmartCropBenchmarkMetrics,
): string {
  const names = Object.keys(metrics.detectors);
  const sections = views.map((view) => {
    const figures = [
      `<figure><img alt="original" src="${dataUrl(view.original)}"><figcaption>original</figcaption></figure>`,
      ...view.crops.map((crop) => {
        const label = crop.missed
          ? `${crop.detector} ${crop.set} ${crop.ratio} miss`
          : `${crop.detector} ${crop.set} ${crop.ratio} retention ${crop.retention.toFixed(3)}${crop.hit ? ' hit' : ''}`;
        const image = crop.missed
          ? '<p>miss</p>'
          : crop.png
            ? `<img alt="${escapeHtml(crop.detector)}" src="${dataUrl(crop.png)}">`
            : '<p>skipped</p>';
        return `<figure>${image}<figcaption>${escapeHtml(label)}</figcaption></figure>`;
      }),
    ].join('');
    return `<section><h2>${escapeHtml(view.file)}</h2><p>${escapeHtml(view.orientation)} · ${escapeHtml(view.tags.join(', '))}</p><div class="sheet">${figures}</div></section>`;
  });
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Filevora smart crop</title>
<style>
body { margin: 24px; background: #141414; color: #f2f2f2; font: 14px/1.4 ui-sans-serif, system-ui, sans-serif; }
h1 { font-size: 20px; font-weight: 600; }
h2 { font-size: 16px; font-weight: 600; }
.sheet { display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-end; }
figure { margin: 0; }
img { display: block; max-height: 220px; width: auto; background: #000; }
figcaption { margin-top: 4px; color: #ccc; font-size: 12px; }
section { margin: 28px 0; }
</style>
</head>
<body>
<h1>Filevora smart crop</h1>
<p>${metrics.images} images. Sets ${escapeHtml(metrics.sets.join(', '))}. Detectors ${escapeHtml(names.join(', '))}.</p>
${sections.join('\n')}
</body>
</html>
`;
}

async function scoreImage(
  labeled: LabeledImage,
  sets: readonly SmartCropRatioSet[],
  detectors: readonly BenchDetector[],
  instances: Record<BenchDetector, FocusDetector>,
): Promise<{ samples: Sample[]; view: ImageView }> {
  const image = await analyzeImage(sharp, labeled.path, ANALYSIS_LONG_SIDE);
  const subject = subjectPixelBox(
    labeled.subject,
    image.sourceWidth,
    image.sourceHeight,
  );
  const orientation = sourceOrientation(image.sourceWidth, image.sourceHeight);
  const samples: Sample[] = [];
  const crops: CropView[] = [];
  for (const set of sets) {
    const ratio = chooseSmartRatio(image.sourceWidth, image.sourceHeight, set);
    const request = analysisRequest(image, ratio);
    for (const name of detectors) {
      const started = performance.now();
      let detection: FocusDetection | null = null;
      const detector = instances[name];
      if (request) {
        try {
          detection = await detector(image, request);
        } catch {
          detection = null;
        }
      }
      const ms = performance.now() - started;
      // A source that cannot take the crop is a skip. A detector that
      // returns nothing or throws is a miss. `smartCropBox` centers when
      // focus is omitted, so scoring that box would report a broken
      // detector as a successful centered crop.
      if (request && !detection) {
        samples.push({
          detector: name,
          orientation,
          ratio,
          retention: 0,
          hit: false,
          focusDistance: 1,
          ms,
          missed: true,
        });
        crops.push({
          detector: name,
          set,
          ratio,
          retention: 0,
          hit: false,
          png: null,
          missed: true,
        });
        continue;
      }
      const focus = detection
        ? focusPixels(detection, image.sourceWidth, image.sourceHeight)
        : undefined;
      const crop = smartCropBox(
        image.sourceWidth,
        image.sourceHeight,
        ratio,
        MIN_TRIM,
        focus,
      );
      if (!isPixelBox(crop)) {
        samples.push({
          detector: name,
          orientation,
          ratio,
          retention: 0,
          hit: false,
          focusDistance: 1,
          ms,
          missed: false,
        });
        crops.push({
          detector: name,
          set,
          ratio,
          retention: 0,
          hit: false,
          png: null,
          missed: false,
        });
        continue;
      }
      const retention = retentionOf(crop, subject);
      const hit = retention >= 0.9;
      const focusDistance = focusDistanceOf(
        crop,
        subject,
        image.sourceWidth,
        image.sourceHeight,
      );
      samples.push({
        detector: name,
        orientation,
        ratio,
        retention,
        hit,
        focusDistance,
        ms,
        missed: false,
      });
      crops.push({
        detector: name,
        set,
        ratio,
        retention,
        hit,
        png: await cropPng(labeled.path, crop),
        missed: false,
      });
    }
  }
  const view: ImageView = {
    file: labeled.file,
    tags: labeled.tags,
    orientation,
    original: await outlinedOriginal(labeled.path, subject),
    crops,
  };
  return { samples, view };
}

/**
 * Scores every image with `chooseSmartRatio`, `smartCropBox`, and each detector.
 * Writes `metrics.json` and `index.html` when `outDir` is set.
 */
export async function runSmartCropBenchmark(
  input: BenchArgs & {
    outDir?: string;
    /**
     * Replaces a built-in detector. The CLI does not set this.
     * Returning null, or throwing, is a miss.
     */
    detectorOverrides?: Partial<Record<BenchDetector, FocusDetector>>;
  },
): Promise<{
  metrics: SmartCropBenchmarkMetrics;
  html: string;
  outDir?: string;
}> {
  const loaded = loadLabeledSet(input.dir);
  const instances = {} as Record<BenchDetector, FocusDetector>;
  for (const name of input.detectors) {
    instances[name] =
      input.detectorOverrides?.[name] ?? DETECTOR_FACTORIES[name]();
  }
  const samples: Sample[] = [];
  const views: ImageView[] = [];
  for (const labeled of loaded.images) {
    const scored = await scoreImage(
      labeled,
      input.sets,
      input.detectors,
      instances,
    );
    samples.push(...scored.samples);
    views.push(scored.view);
  }
  const metrics = metricsFrom(samples, input, loaded.images.length);
  const html = renderHtml(views, metrics);
  if (input.outDir) {
    mkdirSync(input.outDir, { recursive: true });
    writeFileSync(
      path.join(input.outDir, 'metrics.json'),
      `${JSON.stringify(metrics, null, 2)}\n`,
    );
    writeFileSync(path.join(input.outDir, 'index.html'), html);
  }
  return { metrics, html, ...(input.outDir ? { outDir: input.outDir } : {}) };
}

export async function main(argv: readonly string[]): Promise<string> {
  const args = parseBenchArgs(argv);
  const outDir = path.join(tmpdir(), `filevora-smart-crop-${process.pid}`);
  const { metrics } = await runSmartCropBenchmark({ ...args, outDir });
  console.log(formatBenchmarkTable(metrics));
  console.log(path.resolve(outDir));
  return path.resolve(outDir);
}
