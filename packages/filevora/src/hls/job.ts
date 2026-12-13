/**
 * Job type `hls`: payload shape, preset resolution, and the file state after
 * an HLS job stops without a new package.
 *
 * @experimental HLS output (ADR 0030).
 */
import { fail } from '../errors/error.js';
import type { Sql } from '../metadata/sqlite.js';
import {
  findPreset,
  isHlsOnlyPreset,
  type NamedPreset,
} from '../presets/catalog.js';
import {
  HLS_TRANSFORM_PRESET,
  hlsTransformPresetDefaults,
} from '../presets/expand.js';
import type { CustomPresetMap } from '../presets/schema.js';
import { assertHlsOptions, type VideoHlsOptions } from './options.js';

/** Job type of every HLS-only encode. */
export const HLS_JOB_TYPE = 'hls';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The HLS-only preset called `name`: built in (`video-hls`), custom (a lone
 * `video.hls`), or the synthesized transform preset `hls` (a custom preset
 * named `hls` wins). `undefined` for every other preset.
 */
export function findHlsOnlyPreset(
  name: string,
  custom: CustomPresetMap = {},
): NamedPreset | undefined {
  const named = findPreset(name, custom) ?? hlsTransformPresetDefaults(name);
  return named && isHlsOnlyPreset(named) ? named : undefined;
}

/** The `video.hls` options of an HLS-only preset, without `op`. */
export function hlsPresetOptions(preset: NamedPreset): VideoHlsOptions {
  return assertHlsOptions(preset.outputs[0]?.operations[0]);
}

/**
 * Payload of an `hls` job. Only validated numbers and enums: the payload is
 * also the stored retry descriptor, so a retry encodes with the same options.
 */
export function hlsJobPayload(input: {
  preset: string;
  hls: VideoHlsOptions;
  onlyFailed: boolean;
}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    preset: input.preset,
    hls: { ...input.hls },
    onlyFailed: input.onlyFailed,
  };
}

/**
 * What the worker encodes for an `hls` job. Options stored on the job win
 * (they are checked again: payloads come from Redis and the database); an
 * older payload without them falls back to the named preset.
 */
export function hlsJobOptions(
  payload: Record<string, unknown>,
  filePreset: string | null,
  custom: CustomPresetMap = {},
): { recipeId: string; options: VideoHlsOptions } {
  const recipeId =
    typeof payload.preset === 'string' && payload.preset
      ? payload.preset
      : filePreset || 'video-hls';
  if (isRecord(payload.hls)) {
    return { recipeId, options: assertHlsOptions(payload.hls) };
  }
  const named = findHlsOnlyPreset(recipeId, custom);
  if (!named) {
    throw fail('INVALID_RECIPE', {
      message: `Preset "${recipeId}" does not produce only an HLS package.`,
    });
  }
  return { recipeId, options: hlsPresetOptions(named) };
}

/**
 * Options of the newest `hls` job of a file that used the synthesized `hls`
 * preset, so a reprocess after a `video.hls` transform encodes like that
 * transform. `{}` (config defaults) when there is none or it is unreadable.
 */
export async function lastTransformHlsOptions(
  sql: Sql,
  tenantId: string,
  fileId: string,
): Promise<VideoHlsOptions> {
  const row = await sql.get<{ descriptor_json: string }>(
    `SELECT descriptor_json FROM filevora_jobs
     WHERE tenant_id = ? AND file_id = ? AND type = ?
     ORDER BY queued_at DESC, id DESC
     LIMIT 1`,
    [tenantId, fileId, HLS_JOB_TYPE],
  );
  if (!row) return {};
  try {
    const descriptor = JSON.parse(row.descriptor_json) as unknown;
    if (
      isRecord(descriptor) &&
      descriptor.preset === HLS_TRANSFORM_PRESET &&
      isRecord(descriptor.hls)
    ) {
      return assertHlsOptions(descriptor.hls);
    }
  } catch {
    // An unreadable descriptor encodes with the config defaults.
  }
  return {};
}

/**
 * File state when an `hls` job fails or is cancelled. HLS is added next to
 * the file's other versions: when any version (or the previous package) is
 * still ready the file is `partially_ready`, otherwise `failed`.
 */
export async function stateAfterHlsStop(
  sql: Sql,
  fileId: string,
): Promise<'failed' | 'partially_ready'> {
  const ready = await sql.get<{ id: string }>(
    `SELECT id FROM variants WHERE file_id = ? AND status = 'ready' LIMIT 1`,
    [fileId],
  );
  return ready ? 'partially_ready' : 'failed';
}
