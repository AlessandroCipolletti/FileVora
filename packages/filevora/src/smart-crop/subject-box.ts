/**
 * Normalized subject box from a Gemini description. Invalid values are a miss.
 * The crop path never calls Gemini; it only reads a box that is already stored.
 */

export interface SubjectBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

const EDGE = 1e-4;

function unit(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
  );
}

/** `{ x, y, width, height }` in 0..1, origin top-left. Anything else is null. */
export function parseSubjectBox(value: unknown): SubjectBox | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const box = value as Record<string, unknown>;
  const { x, y, width, height } = box;
  if (!unit(x) || !unit(y) || !unit(width) || !unit(height)) return null;
  if (width <= 0 || height <= 0) return null;
  if (x + width > 1 + EDGE || y + height > 1 + EDGE) return null;
  return { x, y, width, height };
}
