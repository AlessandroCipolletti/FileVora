import {
  isFrameOperation,
  isHlsOperation,
  type FileTransformOperation,
} from '../transform/schema.js';
import {
  type CustomPreset,
  type CustomPresetMap,
  parseCustomPresets,
} from './schema.js';

export type PresetFamily = 'image' | 'video' | 'audio' | 'pdf' | 'office';
export type PresetDelivery = 'legacy' | 'versions' | 'transform';

export interface PresetOutput {
  version: string;
  operations: FileTransformOperation[];
}

export interface NamedPreset {
  name: string;
  families: PresetFamily[];
  source: 'builtin' | 'custom';
  /** `legacy` keeps the original web-optimized processors. */
  delivery: PresetDelivery;
  outputs: PresetOutput[];
  /** Set on presets outside the semver promise (ADR 0030), e.g. `video-hls`. */
  experimental?: true;
}

export interface PresetSummary {
  name: string;
  families: PresetFamily[];
  source: 'builtin' | 'custom';
  delivery: PresetDelivery;
  versions: string[];
  /** Set on presets outside the semver promise (ADR 0030), e.g. `video-hls`. */
  experimental?: true;
}

const imageResize = (
  version: string,
  width: number,
  height?: number,
  fit: 'cover' | 'contain' = 'contain',
): PresetOutput => ({
  version,
  operations: [
    {
      op: 'image.resize',
      width,
      ...(height ? { height } : {}),
      fit,
    },
  ],
});

export const BUILTIN_PRESETS: NamedPreset[] = [
  {
    name: 'media-library',
    families: ['image', 'video', 'audio'],
    source: 'builtin',
    delivery: 'legacy',
    outputs: [
      imageResize('HD', 5000),
      imageResize('STD', 2500),
      imageResize('SD', 640),
    ],
  },
  {
    name: 'web-optimized',
    families: ['image', 'video', 'audio'],
    source: 'builtin',
    delivery: 'legacy',
    outputs: [
      imageResize('thumbnail', 480),
      imageResize('optimized', 1280),
      imageResize('hd', 1920),
    ],
  },
  {
    name: 'thumbnail',
    families: ['image'],
    source: 'builtin',
    delivery: 'transform',
    outputs: [imageResize('thumbnail', 480)],
  },
  {
    name: 'avatar',
    families: ['image'],
    source: 'builtin',
    delivery: 'transform',
    outputs: [imageResize('avatar', 512, 512, 'cover')],
  },
  {
    name: 'og-image',
    families: ['image'],
    source: 'builtin',
    delivery: 'transform',
    outputs: [imageResize('og', 1200, 630, 'cover')],
  },
  {
    name: 'hero',
    families: ['image'],
    source: 'builtin',
    delivery: 'transform',
    outputs: [imageResize('hero', 1920)],
  },
  {
    name: 'social-square',
    families: ['image'],
    source: 'builtin',
    delivery: 'transform',
    outputs: [imageResize('square', 1080, 1080, 'cover')],
  },
  {
    name: 'video-480p',
    families: ['video'],
    source: 'builtin',
    delivery: 'transform',
    outputs: [
      { version: '480p', operations: [{ op: 'video.resize', height: 480 }] },
    ],
  },
  {
    name: 'video-720p',
    families: ['video'],
    source: 'builtin',
    delivery: 'transform',
    outputs: [
      { version: '720p', operations: [{ op: 'video.resize', height: 720 }] },
    ],
  },
  {
    name: 'video-1080p',
    families: ['video'],
    source: 'builtin',
    delivery: 'transform',
    outputs: [
      {
        version: '1080p',
        operations: [{ op: 'video.resize', height: 1080 }],
      },
    ],
  },
  {
    name: 'video-preview',
    families: ['video'],
    source: 'builtin',
    delivery: 'transform',
    outputs: [
      {
        version: 'preview',
        operations: [
          { op: 'video.trim', startMs: 0, endMs: 5000 },
          { op: 'video.resize', height: 480 },
        ],
      },
    ],
  },
  {
    name: 'poster',
    families: ['video'],
    source: 'builtin',
    delivery: 'versions',
    outputs: [
      {
        version: 'poster',
        operations: [{ op: 'video.poster', atMs: 0, width: 1280 }],
      },
    ],
  },
  {
    name: 'thumbnails',
    families: ['video'],
    source: 'builtin',
    delivery: 'versions',
    outputs: [
      {
        version: 'thumb',
        operations: [{ op: 'video.thumbnails', count: 4, width: 160 }],
      },
    ],
  },
  {
    name: 'sprites',
    families: ['video'],
    source: 'builtin',
    delivery: 'versions',
    outputs: [
      {
        version: 'sprite',
        operations: [
          { op: 'video.sprite', columns: 4, rows: 2, cellWidth: 80 },
        ],
      },
    ],
  },
  {
    name: 'pdf-pages',
    families: ['pdf'],
    source: 'builtin',
    delivery: 'versions',
    outputs: [
      {
        version: 'page',
        operations: [{ op: 'pdf.pages', format: 'png', dpi: 72, width: 640 }],
      },
    ],
  },
  {
    name: 'pdf-text',
    families: ['pdf'],
    source: 'builtin',
    delivery: 'versions',
    outputs: [
      {
        version: 'text',
        operations: [{ op: 'pdf.text' }],
      },
    ],
  },
  {
    name: 'pdf-cover',
    families: ['pdf'],
    source: 'builtin',
    delivery: 'versions',
    outputs: [
      {
        version: 'page',
        operations: [
          { op: 'pdf.pages', pages: [1], format: 'webp', dpi: 72, width: 800 },
        ],
      },
    ],
  },
  {
    name: 'audio-mp3',
    families: ['audio'],
    source: 'builtin',
    delivery: 'versions',
    outputs: [
      {
        version: 'mp3',
        operations: [
          { op: 'audio.transcode', format: 'mp3', bitrateKbps: 128 },
        ],
      },
    ],
  },
  {
    name: 'audio-aac',
    families: ['audio'],
    source: 'builtin',
    delivery: 'versions',
    outputs: [
      {
        version: 'aac',
        operations: [
          { op: 'audio.transcode', format: 'aac', bitrateKbps: 128 },
        ],
      },
    ],
  },
  {
    name: 'audio-loudnorm',
    families: ['audio'],
    source: 'builtin',
    delivery: 'versions',
    outputs: [
      {
        version: 'normalized',
        operations: [{ op: 'audio.loudnorm', format: 'aac', bitrateKbps: 128 }],
      },
    ],
  },
  {
    name: 'audio-waveform',
    families: ['audio'],
    source: 'builtin',
    delivery: 'versions',
    outputs: [
      {
        version: 'waveform',
        operations: [
          { op: 'audio.waveform', width: 640, height: 120, peaks: 100 },
        ],
      },
    ],
  },
  {
    name: 'audio-describe',
    families: ['audio'],
    source: 'builtin',
    delivery: 'versions',
    outputs: [
      {
        version: 'describe',
        operations: [{ op: 'audio.describe' }],
      },
    ],
  },
  {
    name: 'office-pdf',
    families: ['office'],
    source: 'builtin',
    delivery: 'versions',
    outputs: [
      {
        version: 'pdf',
        operations: [{ op: 'office.toPdf' }],
      },
    ],
  },
  {
    // @experimental HLS output (ADR 0030): adaptive-bitrate VOD package as version `hls`.
    name: 'video-hls',
    families: ['video'],
    source: 'builtin',
    delivery: 'versions',
    outputs: [{ version: 'hls', operations: [{ op: 'video.hls' }] }],
    experimental: true,
  },
];

const BUILTIN_NAMES = new Set(BUILTIN_PRESETS.map((preset) => preset.name));

export function customPresetMap(value: unknown): CustomPresetMap {
  return parseCustomPresets(value, BUILTIN_NAMES);
}

export function findPreset(
  name: string,
  custom: CustomPresetMap = {},
  thumbnailWidth = 480,
): NamedPreset | undefined {
  const builtin = BUILTIN_PRESETS.find((preset) => preset.name === name);
  if (builtin) return withThumbnailWidth(builtin, thumbnailWidth);
  const extra = custom[name];
  if (!extra) return undefined;
  return customToNamed(name, extra);
}

export function listPresets(custom: CustomPresetMap = {}): PresetSummary[] {
  const builtins = BUILTIN_PRESETS.map(summarize);
  const extras = Object.entries(custom).map(([name, preset]) =>
    summarize(customToNamed(name, preset)),
  );
  return [...builtins, ...extras];
}

export function presetNamesFor(
  family: PresetFamily | 'pdf' | 'other',
  custom: CustomPresetMap = {},
): string[] {
  return listPresets(custom)
    .filter((preset) => preset.families.includes(family as PresetFamily))
    .map((preset) => preset.name);
}

/** True when any output of the preset is a `video.hls` package. @experimental */
export function publishesHls(preset: NamedPreset): boolean {
  return preset.outputs.some((output) =>
    output.operations.some((operation) => isHlsOperation(operation.op)),
  );
}

/**
 * Names of the custom presets that publish HLS next to other outputs (frame
 * stills). They run as `preset` jobs, so the stale-package sweep finds their
 * files by `files.preset` rather than by an `hls` job or row. @experimental
 */
export function combinedHlsPresetNames(custom: CustomPresetMap = {}): string[] {
  return Object.entries(custom)
    .map(([name, preset]) => customToNamed(name, preset))
    .filter((preset) => publishesHls(preset) && !isHlsOnlyPreset(preset))
    .map((preset) => preset.name);
}

/**
 * True when the preset's only work is one `video.hls` package (`video-hls`, a
 * custom preset with a lone `video.hls`, or the synthesized `hls` transform
 * preset). Such work runs as job type `hls`. @experimental
 */
export function isHlsOnlyPreset(preset: NamedPreset): boolean {
  const [output] = preset.outputs;
  return (
    preset.outputs.length === 1 &&
    output !== undefined &&
    output.operations.length === 1 &&
    output.operations[0] !== undefined &&
    isHlsOperation(output.operations[0].op)
  );
}

function withThumbnailWidth(
  preset: NamedPreset,
  thumbnailWidth: number,
): NamedPreset {
  if (preset.name !== 'web-optimized' && preset.name !== 'thumbnail') {
    return preset;
  }
  return {
    ...preset,
    outputs: preset.outputs.map((output) => {
      if (output.version !== 'thumbnail') return output;
      return {
        ...output,
        operations: output.operations.map((operation) =>
          operation.op === 'image.resize'
            ? { ...operation, width: thumbnailWidth }
            : operation,
        ),
      };
    }),
  };
}

/**
 * One output per frame still, named like the built-in presets (`poster`,
 * `thumb`, `sprite`); repeats get `-2`, `-3`, ... Used by the `frames`
 * transform and by custom presets that combine stills with `video.hls`.
 */
export function frameOutputs(
  operations: FileTransformOperation[],
): PresetOutput[] {
  const used = new Set<string>();
  return operations.map((operation) => {
    const base =
      operation.op === 'video.poster'
        ? 'poster'
        : operation.op === 'video.sprite'
          ? 'sprite'
          : 'thumb';
    let version = base;
    let suffix = 2;
    while (used.has(version)) {
      version = `${base}-${suffix}`;
      suffix += 1;
    }
    used.add(version);
    return { version, operations: [operation] };
  });
}

function customToNamed(name: string, preset: CustomPreset): NamedPreset {
  const hlsOperations = preset.operations.filter((operation) =>
    isHlsOperation(operation.op),
  );
  if (hlsOperations.length > 0) {
    // @experimental: the stills (validated by parseCustomPresets) run first so
    // the poster is ready before the long encode; the package is always `hls`.
    const stills = preset.operations.filter(
      (operation) => !isHlsOperation(operation.op),
    );
    return {
      name,
      families: [preset.family],
      source: 'custom',
      delivery: 'versions',
      outputs: [
        ...frameOutputs(stills),
        { version: 'hls', operations: hlsOperations },
      ],
      experimental: true,
    };
  }
  const poster = preset.operations.some(
    (operation) =>
      isFrameOperation(operation.op) ||
      operation.op === 'pdf.pages' ||
      operation.op === 'pdf.text' ||
      operation.op === 'office.toPdf' ||
      operation.op === 'audio.transcode' ||
      operation.op === 'audio.loudnorm' ||
      operation.op === 'audio.waveform' ||
      operation.op === 'audio.describe',
  );
  return {
    name,
    families: [preset.family],
    source: 'custom',
    delivery: poster ? 'versions' : 'transform',
    outputs: [{ version: preset.version, operations: preset.operations }],
  };
}

function summarize(preset: NamedPreset): PresetSummary {
  return {
    name: preset.name,
    families: preset.families,
    source: preset.source,
    delivery: preset.delivery,
    versions: preset.outputs.map((output) => output.version),
    ...(preset.experimental ? { experimental: true as const } : {}),
  };
}
