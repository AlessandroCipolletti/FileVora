/**
 * Ordered focus chain. A null or a throw is a miss and the next detector
 * runs. The error is not logged. `attention` is appended when the name
 * list does not already include it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { fail } from '../../errors/error.js';
import type { AnalysisImage, FocusDetection, FocusDetector } from '../types.js';
import { createAttentionDetector } from './attention.js';
import { createEntropyDetector } from './entropy.js';
import { createSmartcropDetector } from './smartcrop.js';

export const DETECTOR_TOKENS = [
  'smartcrop',
  'attention',
  'entropy',
  'faces',
  'descriptions',
] as const;

export type DetectorToken = (typeof DETECTOR_TOKENS)[number];

const KNOWN = new Set<string>(DETECTOR_TOKENS);

const KNOWN_LIST = DETECTOR_TOKENS.join(', ');

function isDetectorToken(value: string): value is DetectorToken {
  return KNOWN.has(value);
}

/**
 * Comma-separated detector names. Tokens are trimmed. An empty list or
 * any unknown token is `INVALID_CONFIG`. Does not append `attention`.
 */
export function parseDetectorList(value: string): DetectorToken[] {
  const tokens = value
    .split(',')
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) {
    throw fail('INVALID_CONFIG', {
      message: `Smart-crop detector list is empty. Known detectors: ${KNOWN_LIST}.`,
    });
  }
  const parsed: DetectorToken[] = [];
  for (const token of tokens) {
    if (!isDetectorToken(token)) {
      throw fail('INVALID_CONFIG', {
        message: `Unknown smart-crop detector "${token}". Known detectors: ${KNOWN_LIST}.`,
      });
    }
    parsed.push(token);
  }
  return parsed;
}

/** Append `attention` once when the list does not already name it. */
export function appendAttention(
  tokens: readonly DetectorToken[],
): DetectorToken[] {
  if (tokens.includes('attention')) return [...tokens];
  return [...tokens, 'attention'];
}

const detectorOverrides = new AsyncLocalStorage<
  Partial<Record<DetectorToken, FocusDetector>>
>();

/**
 * Runs `fn` with detectors that replace the built-ins for those tokens.
 * Production publishes never set this. Tests use it so a named `smartcrop`
 * can throw while `attention` stays the real detector, including when
 * those tests run in parallel.
 */
export function withDetectorOverrides<T>(
  overrides: Partial<Record<DetectorToken, FocusDetector>>,
  fn: () => Promise<T>,
): Promise<T> {
  return detectorOverrides.run(overrides, fn);
}

/**
 * Resolver for a known token. `faces` returns null: no face model ships.
 * `descriptions` returns null here. `run.ts` reads a stored subject box
 * when `useDescriptions` is on and descriptions are already enabled.
 */
export function detectorFor(token: DetectorToken): FocusDetector {
  const override = detectorOverrides.getStore()?.[token];
  if (override) return override;
  switch (token) {
    case 'smartcrop':
      return createSmartcropDetector();
    case 'attention':
      return createAttentionDetector();
    case 'entropy':
      return createEntropyDetector();
    case 'faces':
    case 'descriptions':
      return async () => null;
  }
}

/** Record the host function as source `host`. A null or a throw still propagates. */
export function withHostSource(detector: FocusDetector): FocusDetector {
  return async (image, request) => {
    const found = await detector(image, request);
    if (!found) return null;
    return { ...found, source: 'host' };
  };
}

export async function runFocusChain(input: {
  /** Runs first, with source `host`. A null or a throw continues into `detectors`. */
  host?: FocusDetector;
  detectors: readonly FocusDetector[];
  image: AnalysisImage;
  request: { width: number; height: number };
}): Promise<FocusDetection | null> {
  const detectors = input.host
    ? [withHostSource(input.host), ...input.detectors]
    : input.detectors;
  for (const detector of detectors) {
    try {
      const found = await detector(input.image, input.request);
      if (found) return found;
    } catch {
      // A throw is a miss. Do not log the image.
    }
  }
  return null;
}
