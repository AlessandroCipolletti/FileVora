import type { Placeholder } from '../placeholders/types.js';
import type { HlsVersionDetails } from '../types/index.js';
import type { ProgressDescription } from './description.js';

/** One progress shape for upload, remote download, encoding, and transforms. */
export const PROGRESS_EVENT_FIELDS = {
  schemaVersion: '1',
  fileId: 'string',
  parentId: 'string | null?',
  jobId: 'string | null',
  phase: 'upload | download | processing',
  state: 'string',
  percentage: 'number | null',
  etaMs: 'number | null',
  quiet: 'boolean',
  terminal: 'boolean',
  errorCode: 'string?',
  versions:
    'Record<version, { version, status, url?, mime?, bytes?, hls? }>? (hls: experimental package details on versions.hls)',
  description:
    '{ status: pending | done | failed, terminal: boolean, errorCode?: DESCRIPTION_FAILED }? (only when a description was requested)',
  placeholder:
    'Placeholder | null? (present once computed; encoder failure omits or null)',
} as const;

type _ProgressFieldsCoverEvent =
  Exclude<keyof ProgressEvent, keyof typeof PROGRESS_EVENT_FIELDS> extends never
    ? true
    : never;
const _progressFieldsCoverEvent: _ProgressFieldsCoverEvent = true;
void _progressFieldsCoverEvent;

export interface ProgressVersion {
  version: string;
  status: 'ready' | 'failed';
  url?: string;
  mime?: string;
  bytes?: number;
  /**
   * @experimental HLS output (ADR 0030). Package details, on `versions.hls`
   * only. Carries no URL, so stored events keep it.
   */
  hls?: HlsVersionDetails;
}

export interface ProgressEvent {
  schemaVersion: 1;
  fileId: string;
  /**
   * Folder parent. Null at the root. Set when the snapshot is built from a
   * file row. Additive in 1.10; `schemaVersion` stays 1.
   */
  parentId?: string | null;
  jobId: string | null;
  phase: 'upload' | 'download' | 'processing';
  state: string;
  percentage: number | null;
  etaMs: number | null;
  quiet: boolean;
  terminal: boolean;
  errorCode?: string;
  /** Present on the terminal success event. `_original` is the current original. */
  versions?: Record<string, ProgressVersion>;
  /**
   * Only present when the asset asked for a description. `state` and `terminal` keep
   * describing processing. A failed description never changes them.
   */
  description?: ProgressDescription;
  /** Set once placeholder metadata is stored (mid-processing or terminal). */
  placeholder?: Placeholder | null;
}
