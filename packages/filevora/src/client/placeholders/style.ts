import type { Placeholder } from '../../placeholders/types.js';

const FALLBACK_BACKGROUND = '#e5e5e5';
const FALLBACK_TEXT = '#000000';

export type PlaceholderStyle = {
  backgroundColor: string;
  aspectRatio: number;
};

/** Layout styles from dominant color and stored aspect ratio (no hash decode). */
export function placeholderStyle(placeholder: Placeholder): PlaceholderStyle {
  return {
    backgroundColor: placeholder.dominantColor ?? FALLBACK_BACKGROUND,
    aspectRatio: placeholder.aspectRatio,
  };
}

export function placeholderTextColor(placeholder: Placeholder): string {
  return placeholder.textColor ?? FALLBACK_TEXT;
}
