/**
 * Built-in HLS defaults. Kept free of imports so `config/` and `hls/` can both
 * read them without an import cycle.
 *
 * @experimental HLS output (ADR 0030).
 */

/** Short-side targets of the default ladder. */
export const DEFAULT_HLS_RENDITIONS: readonly number[] = Object.freeze([
  360, 480, 720, 1080,
]);

/** Target video bitrate in bits per second, keyed by short side. */
export const DEFAULT_HLS_BITRATES: Readonly<Record<string, number>> =
  Object.freeze({
    '360': 800_000,
    '480': 1_400_000,
    '720': 2_800_000,
    '1080': 5_000_000,
    '1440': 9_000_000,
    '2160': 16_000_000,
  });

export const DEFAULT_HLS_SEGMENT_SECONDS = 6;
export const DEFAULT_HLS_URL_TTL_SECONDS = 14_400;
export const DEFAULT_HLS_SEGMENT_URL_TTL_SECONDS = 300;
