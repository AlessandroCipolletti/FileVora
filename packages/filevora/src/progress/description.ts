/**
 * The description part of a progress snapshot and of every webhook body.
 * It is separate from `state` and `terminal`, which keep describing processing only.
 */
export const DESCRIPTION_FAILED = 'DESCRIPTION_FAILED' as const;

export interface ProgressDescription {
  /** The stored description status. `pending` covers both queued and running. */
  status: 'pending' | 'done' | 'failed';
  /** True once the description will not change by itself: finished, failed, or can no longer run. */
  terminal: boolean;
  /** A constant code, never the provider message. Set only when `status` is `failed`. */
  errorCode?: typeof DESCRIPTION_FAILED;
}

/** Processing states after which no description job can still be started for the asset. */
const DEAD_PROCESSING = new Set(['failed', 'quarantined', 'deleted']);

/**
 * `undefined` when the asset never asked for a description, so assets without one keep the
 * exact snapshot they had before this field existed.
 */
export function descriptionProgress(input: {
  status: string | null | undefined;
  processingState: string;
}): ProgressDescription | undefined {
  if (input.status === 'done') return { status: 'done', terminal: true };
  if (input.status === 'failed') {
    return { status: 'failed', terminal: true, errorCode: DESCRIPTION_FAILED };
  }
  if (input.status === 'pending') {
    return {
      status: 'pending',
      terminal: DEAD_PROCESSING.has(input.processingState),
    };
  }
  return undefined;
}
