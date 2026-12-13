/**
 * The `hls` object stored in `filevora_asset_versions.metadata_json` of the
 * `hls` version row: `{ "hls": HlsPackageMetadata }`.
 *
 * @experimental HLS output (ADR 0030).
 */

/** @experimental */
export interface HlsPackageMetadata {
  packageId: string;
  segmentSeconds: number;
  segmentFormat: 'fmp4' | 'ts';
  audio: 'shared' | 'muxed' | 'none';
  /** Ascending by height. `bitrate` is the master BANDWIDTH (measured peak), not the target. */
  renditions: Array<{
    name: string;
    width: number;
    height: number;
    bitrate: number;
    codecs?: string;
  }>;
  /** Segment objects in the package, all renditions together. */
  segmentCount: number;
  encoder: 'libx264';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Parse `metadata_json`. Returns null for null, malformed, or non-HLS metadata. */
export function readHlsMetadata(
  raw: string | null | undefined,
): HlsPackageMetadata | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.hls)) return null;
  const hls = parsed.hls;
  if (typeof hls.packageId !== 'string' || !hls.packageId) return null;
  const renditions = Array.isArray(hls.renditions)
    ? hls.renditions.filter(isRecord).flatMap((entry) =>
        typeof entry.name === 'string' &&
        positive(entry.width) &&
        positive(entry.height) &&
        positive(entry.bitrate)
          ? [
              {
                name: entry.name,
                width: entry.width,
                height: entry.height,
                bitrate: entry.bitrate,
                ...(typeof entry.codecs === 'string'
                  ? { codecs: entry.codecs }
                  : {}),
              },
            ]
          : [],
      )
    : [];
  return {
    packageId: hls.packageId,
    segmentSeconds: positive(hls.segmentSeconds) ? hls.segmentSeconds : 0,
    segmentFormat: hls.segmentFormat === 'ts' ? 'ts' : 'fmp4',
    audio: hls.audio === 'muxed' || hls.audio === 'none' ? hls.audio : 'shared',
    renditions,
    segmentCount: positive(hls.segmentCount) ? hls.segmentCount : 0,
    encoder: 'libx264',
  };
}

/** Serialize for `metadata_json`. */
export function writeHlsMetadata(meta: HlsPackageMetadata): string {
  return JSON.stringify({ hls: meta });
}
