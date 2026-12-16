/**
 * Smart-crop settings (ADR 0044). `detector` is the comma-separated token
 * list. A host `FocusDetector` lives on `hostDetector`. It is not an
 * environment variable and it is not part of the JSON schema.
 */
import { fail } from '../errors/error.js';
import {
  parseDetectorList,
  withHostSource,
  type DetectorToken,
} from './detectors/chain.js';
import type { SmartCropRatioSet } from './ratio.js';
import type { FocusDetector } from './types.js';

export const DEFAULT_SMART_CROP_DETECTOR = 'smartcrop,attention';

/** Unset `FILEVORA_SMART_CROP_VERSIONS` means these counterparts. */
export const DEFAULT_SMART_CROP_VERSIONS: Record<string, string[]> = {
  'media-library': ['HD', 'SD'],
  'web-optimized': ['hd', 'thumbnail'],
};

const VERSION_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/;

export interface SmartCropSettings {
  enabled: boolean;
  ratioSet: SmartCropRatioSet;
  minTrim: number;
  /** Comma-separated detector tokens. Not a function. */
  detector: string;
  /**
   * Host function from `createFiles`. Runs before the string chain.
   * Absent when the option was a string or omitted.
   */
  hostDetector?: FocusDetector;
  versions: Record<string, string[]>;
  useDescriptions: boolean;
}

/** A chain token. `faces` returns null. `descriptions` reads a stored box only from `run.ts`. */
export type SmartCropDetectorName = DetectorToken;

/** A name from the chain, or a function the caller injects (tests, later host hook). */
export type SmartCropDetectorRef = SmartCropDetectorName | FocusDetector;

/** Options for one image publish. `enabled: false` matches omitting the argument. */
export interface SmartCropRunOptions {
  enabled: boolean;
  ratioSet: SmartCropRatioSet;
  minTrim: number;
  detectors: readonly SmartCropDetectorRef[];
  versions: readonly string[];
  /** Read a stored description box when descriptions are also enabled. */
  useDescriptions?: boolean;
  /** `descriptions.enabled` on the resolved config. The env flag alone is not enough. */
  descriptionsEnabled?: boolean;
}

export interface SmartCropSettingsInput {
  enabled?: boolean;
  ratioSet?: SmartCropRatioSet;
  minTrim?: number;
  detector?: string;
  versions?: Record<string, readonly string[]>;
  useDescriptions?: boolean;
}

function assertSmartCropName(name: string): void {
  if (!VERSION_NAME.test(name) || name.endsWith('-smart')) {
    throw fail('INVALID_CONFIG', {
      message: `Smart crop name "${name}" is invalid. Names match /^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/ and must not end with -smart.`,
    });
  }
}

/**
 * `preset=A,B;preset=C`. A preset that is absent gets no twins.
 * Names must not already end with `-smart`.
 */
export function parseSmartCropVersions(
  value: string,
): Record<string, string[]> {
  const parts = value
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    throw fail('INVALID_CONFIG', {
      message:
        'FILEVORA_SMART_CROP_VERSIONS is empty. Use preset=A,B;preset=C.',
    });
  }
  const versions: Record<string, string[]> = {};
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) {
      throw fail('INVALID_CONFIG', {
        message: `FILEVORA_SMART_CROP_VERSIONS entry "${part}" must look like preset=A,B.`,
      });
    }
    const preset = part.slice(0, eq).trim();
    const names = part
      .slice(eq + 1)
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
    assertSmartCropName(preset);
    if (names.length === 0) {
      throw fail('INVALID_CONFIG', {
        message: `Smart crop preset "${preset}" needs at least one version name.`,
      });
    }
    if (preset in versions) {
      throw fail('INVALID_CONFIG', {
        message: `Smart crop preset "${preset}" is listed more than once.`,
      });
    }
    for (const name of names) assertSmartCropName(name);
    versions[preset] = names;
  }
  return versions;
}

export function resolveSmartCropVersions(
  value: Record<string, readonly string[]> | undefined,
): Record<string, string[]> {
  if (value === undefined) {
    return {
      'media-library': [...DEFAULT_SMART_CROP_VERSIONS['media-library']!],
      'web-optimized': [...DEFAULT_SMART_CROP_VERSIONS['web-optimized']!],
    };
  }
  const versions: Record<string, string[]> = {};
  for (const [preset, names] of Object.entries(value)) {
    assertSmartCropName(preset);
    if (names.length === 0) {
      throw fail('INVALID_CONFIG', {
        message: `Smart crop preset "${preset}" needs at least one version name.`,
      });
    }
    for (const name of names) assertSmartCropName(name);
    versions[preset] = [...names];
  }
  return versions;
}

/** Apply defaults and reject an unknown detector token via `parseDetectorList`. */
export function resolveSmartCrop(
  input: SmartCropSettingsInput | undefined,
): SmartCropSettings {
  const detector = parseDetectorList(
    input?.detector ?? DEFAULT_SMART_CROP_DETECTOR,
  ).join(',');
  return {
    enabled: input?.enabled ?? false,
    ratioSet: input?.ratioSet ?? '16:9',
    minTrim: input?.minTrim ?? 0.25,
    detector,
    versions: resolveSmartCropVersions(input?.versions),
    useDescriptions: input?.useDescriptions ?? false,
  };
}

/**
 * Options for one preset publisher. `enabled: false` returns undefined so
 * the call matches omitting the argument. A host function is first and is
 * recorded as `host`. String tokens stay strings. `descriptionsEnabled`
 * is the descriptions feature flag, not `useDescriptions` by itself.
 */
export function smartCropRunOptions(
  config: SmartCropSettings,
  preset: string,
  descriptionsEnabled = false,
): SmartCropRunOptions | undefined {
  if (!config.enabled) return undefined;
  return {
    enabled: true,
    ratioSet: config.ratioSet,
    minTrim: config.minTrim,
    detectors: [
      ...(config.hostDetector ? [withHostSource(config.hostDetector)] : []),
      ...parseDetectorList(config.detector),
    ],
    versions: [...(config.versions[preset] ?? [])],
    useDescriptions: config.useDescriptions,
    descriptionsEnabled,
  };
}
