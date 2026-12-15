/** Placeholder payload algorithm version stored in DB and API. */
export const PLACEHOLDER_ALGORITHM_VERSION = 1 as const;

export type PlaceholderSource =
  'original' | 'poster' | 'pdf-page' | 'thumbnail' | 'variant';

export type PlaceholderFormat = 'thumbhash' | 'blurhash';

export type PlaceholderPaletteEntry = {
  color: string;
  weight: number;
};

/** Stored and exposed placeholder metadata (1.9.0). */
export type Placeholder = {
  v: typeof PLACEHOLDER_ALGORITHM_VERSION;
  thumbhash?: string;
  blurhash?: string;
  dominantColor?: string;
  isDark?: boolean;
  textColor?: string;
  palette?: PlaceholderPaletteEntry[];
  width: number;
  height: number;
  aspectRatio: number;
  source: PlaceholderSource;
};
