/**
 * One crop box, then one `${name}-smart` encode per configured counterpart.
 * The Sharp chain stays in the image processors. This module only chooses
 * the box and asks the processor to encode it.
 *
 * Animated GIF and WebP: the encoder already writes the first frame. The
 * twin uses that same function, so it crops that frame too.
 */
import type { ResolvedConfig } from '../config/load.js';
import type { Sql } from '../metadata/sqlite.js';
import { focusJsonSelect } from '../metadata/focus-column.js';
import { hasVersionMetadataColumn } from '../metadata/version-columns.js';
import { loadSharp } from '../processors/sharp-shared.js';
import { claimVariantWrite } from '../processors/variant-slot.js';
import { writeContentAwareVariant } from '../server/content-variant.js';
import type { ContentAwareFile } from '../server/content-variant.js';
import { currentTelemetry } from '../telemetry/index.js';
import type { StorageDriver } from '../types/index.js';
import { recordSystemEventRow } from '../webhooks/notify.js';
import { analyzeImage } from './analyze.js';
import { normalizeBox, smartCropBox } from './box.js';
import {
  appendAttention,
  detectorFor,
  parseDetectorList,
} from './detectors/chain.js';
import { insertFailedSmartVariant } from './failures.js';
import { readManualFocus } from './metadata.js';
import { chooseSmartRatio, orientedSize } from './ratio.js';
import { SMART_CROP_RECIPE_VERSION, smartCropRecipeId } from './recipe.js';
import { createStoredDescriptionDetector } from './stored-box.js';
import type {
  AnalysisImage,
  FocusDetection,
  FocusDetector,
  SmartCropFocusSource,
  SmartCropMetadata,
} from './types.js';

const ANALYSIS_LONG_SIDE = 512;
const MIN_SHORT_SIDE = 64;

const MIGRATE_MESSAGE =
  'Smart crop needs the filevora_asset_versions.metadata_json column. Run filevora migrate.';

import type {
  SmartCropDetectorName,
  SmartCropDetectorRef,
  SmartCropRunOptions,
} from './config.js';

export type {
  SmartCropDetectorName,
  SmartCropDetectorRef,
  SmartCropRunOptions,
};

export type SmartCropTarget = {
  name: string;
  mime: string;
  extension: string;
  /** SD and thumbnail only. HD and hd omit it. */
  sdMaxLong?: number;
};

export type SmartCropExtract = {
  left: number;
  top: number;
  width: number;
  height: number;
};

/**
 * A placeholder argument that is actually the resolved config. Partial
 * configs (placeholders and processing only) do not write the skip event.
 */
export function resolvedEventConfig(
  value: unknown,
): ResolvedConfig | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as { queue?: unknown; smartCrop?: unknown };
  if (record.queue && record.smartCrop) return value as ResolvedConfig;
  return undefined;
}

export type SmartCropRunResult =
  | { names: string[] }
  | { skipped: 'source-too-small' }
  | { code: 'INVALID_CONFIG'; message: string };

type SharpFactory = Awaited<ReturnType<typeof loadSharp>>;

/**
 * Write smart twins for `targets`. Omitted work returns `{ names: [] }`.
 * A short side under 64 returns `{ skipped: 'source-too-small' }` and writes
 * no row. A missing version-metadata column returns `INVALID_CONFIG` and
 * writes no row. A throw while detecting or encoding becomes a failed row
 * for that twin and does not throw.
 */
export async function runSmartCropVersions(input: {
  sql: Sql;
  storage: StorageDriver;
  file: ContentAwareFile;
  presetName: string;
  inputPath: string;
  sharp: SharpFactory;
  options: SmartCropRunOptions;
  onlyFailed?: boolean;
  /**
   * When set, a `source-too-small` result writes a non-webhook
   * `smart_crop.skipped` event. Callers without a resolved config omit it.
   */
  eventConfig?: ResolvedConfig;
  targets: readonly SmartCropTarget[];
  encode: (
    name: string,
    extract: SmartCropExtract,
  ) => Promise<{ body: Buffer; width?: number; height?: number } | null>;
}): Promise<SmartCropRunResult> {
  if (!input.options.enabled) return { names: [] };
  if (!(await hasVersionMetadataColumn(input.sql))) {
    return { code: 'INVALID_CONFIG', message: MIGRATE_MESSAGE };
  }
  if (input.targets.length === 0) return { names: [] };

  const manual = await storedManualPoint(input.sql, input.file.id);
  const { recipeDetectors, detectors } = manual
    ? { recipeDetectors: ['manual'], detectors: [] as FocusDetector[] }
    : focusDetectors(input.options, input.sql, input.file.id);
  const recipeId = smartCropRecipeId(
    {
      ratioSet: input.options.ratioSet,
      minTrim: input.options.minTrim,
      detectors: recipeDetectors,
    },
    manual ?? undefined,
  );
  const fallbackSource = manual ? 'manual' : configuredSource(recipeDetectors);
  const tel = currentTelemetry();
  const started = tel.metering ? performance.now() : 0;
  let outcome: 'success' | 'error' | 'skipped' = 'success';
  let detector = fallbackSource;
  let ratioName: SmartCropMetadata['ratio'] | undefined;
  let failedWrite = false;

  const result = await tel.span(
    'filevora.processing.smart_crop',
    () => ({
      'filevora.processing.step': 'smart_crop',
      'filevora.smart_crop.detector': detector,
    }),
    async (span) => {
      const finish = (value: SmartCropRunResult): SmartCropRunResult => {
        span.set({
          'filevora.outcome': outcome,
          'filevora.smart_crop.detector': detector,
          ...(ratioName ? { 'filevora.smart_crop.ratio': ratioName } : {}),
        });
        return value;
      };

      let prepared: {
        image: AnalysisImage;
        ratio: SmartCropMetadata['ratio'];
        detection: FocusDetection | null;
      } | null = null;
      let detectionFailed = false;
      try {
        const meta = await input.sharp(input.inputPath).metadata();
        const oriented = orientedSize(
          meta.width ?? 0,
          meta.height ?? 0,
          meta.orientation,
        );
        if (Math.min(oriented.width, oriented.height) < MIN_SHORT_SIDE) {
          outcome = 'skipped';
          await noteSourceTooSmall(input);
          return finish({ skipped: 'source-too-small' });
        }
        const image = await analyzeImage(
          input.sharp,
          input.inputPath,
          ANALYSIS_LONG_SIDE,
        );
        if (Math.min(image.sourceWidth, image.sourceHeight) < MIN_SHORT_SIDE) {
          outcome = 'skipped';
          await noteSourceTooSmall(input);
          return finish({ skipped: 'source-too-small' });
        }
        const ratio = chooseSmartRatio(
          image.sourceWidth,
          image.sourceHeight,
          input.options.ratioSet,
        );
        ratioName = ratio;
        const sized = smartCropBox(
          image.sourceWidth,
          image.sourceHeight,
          ratio,
          input.options.minTrim,
        );
        if ('skipped' in sized) {
          outcome = 'skipped';
          await noteSourceTooSmall(input);
          return finish({ skipped: 'source-too-small' });
        }
        const detection = manual
          ? { x: manual.x, y: manual.y, source: 'manual' as const }
          : await firstFocus(detectors, image, {
              width: (sized.width * image.width) / image.sourceWidth,
              height: (sized.height * image.height) / image.sourceHeight,
            });
        if (detection?.source) detector = detection.source;
        prepared = { image, ratio, detection };
      } catch {
        detectionFailed = true;
        outcome = 'error';
      }

      const names: string[] = [];
      for (const target of input.targets) {
        const version = `${target.name}-smart`;
        try {
          if (detectionFailed || !prepared) {
            throw new Error('Smart crop failed.');
          }
          const { image, ratio, detection } = prepared;
          // Detectors speak 0..1. The box math speaks source pixels.
          const focus = detection
            ? {
                x: detection.x * image.sourceWidth,
                y: detection.y * image.sourceHeight,
              }
            : undefined;
          const box =
            target.sdMaxLong === undefined
              ? smartCropBox(
                  image.sourceWidth,
                  image.sourceHeight,
                  ratio,
                  input.options.minTrim,
                  focus,
                )
              : smartCropBox(
                  image.sourceWidth,
                  image.sourceHeight,
                  ratio,
                  input.options.minTrim,
                  focus,
                  target.sdMaxLong,
                );
          if ('skipped' in box) continue;
          const claimed = await claimVariantWrite(input.sql, {
            fileId: input.file.id,
            name: version,
            recipeId,
            recipeVersion: SMART_CROP_RECIPE_VERSION,
            onlyFailed: input.onlyFailed,
          });
          if (!claimed) {
            names.push(version);
            await keepSmartRecipe(input.sql, input.file.id, version, recipeId);
            continue;
          }
          const encoded = await input.encode(target.name, {
            left: box.x,
            top: box.y,
            width: box.width,
            height: box.height,
          });
          if (!encoded) throw new Error('Smart crop failed.');
          const metadata: SmartCropMetadata = {
            v: 1,
            ratio,
            box: normalizeBox(box, image.sourceWidth, image.sourceHeight),
            focus: {
              x: detection?.x ?? 0.5,
              y: detection?.y ?? 0.5,
              source: detection?.source ?? fallbackSource,
            },
            trimmedArea: box.trimmedArea,
          };
          await writeContentAwareVariant(input.sql, input.storage, {
            file: input.file,
            presetName: input.presetName,
            version,
            body: encoded.body,
            mime: target.mime,
            extension: target.extension,
            width: encoded.width,
            height: encoded.height,
            recipeId,
            recipeVersion: SMART_CROP_RECIPE_VERSION,
            metadataJson: JSON.stringify({ crop: metadata }),
            ...(manual ? { share: false } : {}),
          });
          names.push(version);
          await keepSmartRecipe(input.sql, input.file.id, version, recipeId);
        } catch {
          failedWrite = true;
          outcome = 'error';
          await insertFailedSmartVariant(input.sql, {
            fileId: input.file.id,
            name: version,
            recipeId,
            recipeVersion: SMART_CROP_RECIPE_VERSION,
            mime: target.mime,
            onlyFailed: input.onlyFailed,
          }).catch(() => undefined);
          await keepSmartRecipe(input.sql, input.file.id, version, recipeId);
        }
      }
      if (failedWrite) outcome = 'error';
      return finish({ names });
    },
  );

  if (tel.metering) {
    const seconds = (performance.now() - started) / 1000;
    tel.record('filevora.processing.step.duration', seconds, {
      'filevora.processing.step': 'smart_crop',
      'filevora.outcome': outcome,
    });
    tel.record('filevora.smart_crop.duration', seconds, {
      'filevora.smart_crop.detector': detector,
      'filevora.outcome': outcome,
    });
    tel.count('filevora.smart_crop.count', 1, {
      'filevora.smart_crop.detector': detector,
      'filevora.outcome': outcome,
    });
  }
  return result;
}

/** Manual point already stored on the file, or null when the column is empty. */
async function storedManualPoint(
  sql: Sql,
  fileId: string,
): Promise<{ x: number; y: number } | null> {
  const column = await focusJsonSelect(sql);
  const row = await sql.get<{ focus_json: string | null }>(
    `SELECT ${column} FROM files WHERE id = ?`,
    [fileId],
  );
  return readManualFocus(row?.focus_json);
}

/**
 * Drop other recipes for this smart name so the current recipe is the row
 * `get` returns. Content objects stay: another file may still share them.
 */
async function keepSmartRecipe(
  sql: Sql,
  fileId: string,
  name: string,
  recipeId: string,
): Promise<void> {
  await sql.run(
    `DELETE FROM variants
     WHERE file_id = ? AND name = ? AND (recipe_id <> ? OR recipe_version <> ?)`,
    [fileId, name, recipeId, SMART_CROP_RECIPE_VERSION],
  );
}

/** Non-webhook event. Payload is the file id and the reason code only. */
async function noteSourceTooSmall(input: {
  sql: Sql;
  file: ContentAwareFile;
  eventConfig?: ResolvedConfig;
}): Promise<void> {
  if (!input.eventConfig) return;
  await recordSystemEventRow(input.sql, input.eventConfig, {
    tenantId: input.file.tenant_id,
    fileId: input.file.id,
    type: 'smart_crop.skipped',
    payload: { fileId: input.file.id, reason: 'source-too-small' },
    webhook: false,
  }).catch(() => undefined);
}

/**
 * The first non-null detection wins. A throw is a miss when a later
 * detector returns. When every attempt missed and at least one threw,
 * the error leaves this function so each twin can record a failed row.
 * The message is not the detector's, and it carries no pixels.
 */
async function firstFocus(
  detectors: readonly FocusDetector[],
  image: AnalysisImage,
  request: { width: number; height: number },
): Promise<FocusDetection | null> {
  let threw = false;
  for (const detector of detectors) {
    try {
      const found = await detector(image, request);
      if (found) return found;
    } catch {
      threw = true;
    }
  }
  if (threw) throw new Error('Smart crop failed.');
  return null;
}

/**
 * Host functions run first. When both description flags are on, a stored
 * subject box is next (source `descriptions`) and does not call Gemini.
 * Named tokens go through `parseDetectorList`, then `appendAttention`, so
 * attention is the final fallback whenever the name list omits it. A
 * function-only list has no names to parse; `appendAttention` of that
 * empty list is still attention. The recipe id uses this same chain.
 */
function focusDetectors(
  options: SmartCropRunOptions,
  sql: Sql,
  fileId: string,
): { recipeDetectors: string[]; detectors: FocusDetector[] } {
  const built = focusChain(options.detectors);
  if (
    options.useDescriptions !== true ||
    options.descriptionsEnabled !== true
  ) {
    return built;
  }
  const hostCount = options.detectors.filter(
    (ref) => typeof ref === 'function',
  ).length;
  const reader = createStoredDescriptionDetector(sql, fileId);
  const detectors = [
    ...built.detectors.slice(0, hostCount),
    reader,
    ...built.detectors.slice(hostCount),
  ];
  if (built.recipeDetectors.includes('descriptions')) {
    return { recipeDetectors: built.recipeDetectors, detectors };
  }
  return {
    recipeDetectors: [
      ...built.recipeDetectors.slice(0, hostCount),
      'descriptions',
      ...built.recipeDetectors.slice(hostCount),
    ],
    detectors,
  };
}

/**
 * Detector names that go into the recipe id. A manual point replaces this
 * list with `manual` at the call site. Host functions count as `host`.
 */
export function smartCropRecipeDetectors(
  options: SmartCropRunOptions,
): string[] {
  const built = focusChain(options.detectors);
  if (
    options.useDescriptions !== true ||
    options.descriptionsEnabled !== true ||
    built.recipeDetectors.includes('descriptions')
  ) {
    return built.recipeDetectors;
  }
  const hostCount = options.detectors.filter(
    (ref) => typeof ref === 'function',
  ).length;
  return [
    ...built.recipeDetectors.slice(0, hostCount),
    'descriptions',
    ...built.recipeDetectors.slice(hostCount),
  ];
}

function focusChain(refs: readonly SmartCropDetectorRef[]): {
  recipeDetectors: string[];
  detectors: FocusDetector[];
} {
  const hosts: FocusDetector[] = [];
  const names: string[] = [];
  for (const ref of refs) {
    if (typeof ref === 'function') hosts.push(ref);
    else names.push(ref);
  }
  const parsed = names.length === 0 ? [] : parseDetectorList(names.join(','));
  const tokens = appendAttention(parsed);
  return {
    recipeDetectors: [...hosts.map(() => 'host'), ...tokens],
    detectors: [...hosts, ...tokens.map((token) => detectorFor(token))],
  };
}

function configuredSource(chain: readonly string[]): SmartCropFocusSource {
  const first = chain[0];
  switch (first) {
    case 'smartcrop':
    case 'attention':
    case 'entropy':
    case 'faces':
    case 'descriptions':
    case 'host':
    case 'manual':
      return first;
    default:
      return 'host';
  }
}
