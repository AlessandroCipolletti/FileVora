import type { DoctorReport } from '../diagnostics/doctor.js';
import type { PresetSummary } from '../presets/catalog.js';
import type { ProgressEvent } from '../progress/event.js';
import type { RequestContext } from './request-context.js';
import type { WatchProgressOptions } from './service-model.js';

export interface HostProgress {
  uploadPercent(fileId: string): Promise<number | null>;
  progressVersions(
    fileId: string,
    baseUrl: string,
    ctx: RequestContext,
  ): Promise<ProgressEvent['versions']>;
  processingSnapshot(
    fileId: string,
    ctx: RequestContext,
    opts?: { baseUrl?: string },
  ): Promise<ProgressEvent>;
  snapshotProgress(
    fileId: string,
    ctx: RequestContext,
    opts?: { baseUrl?: string },
  ): Promise<ProgressEvent>;
  watchProgress(
    fileId: string,
    ctx: RequestContext,
    opts?: WatchProgressOptions,
  ): AsyncGenerator<ProgressEvent, void, undefined>;
  touch(fileId: string, ctx: RequestContext): Promise<void>;
  doctor(): Promise<DoctorReport>;
  migrate(): Promise<{ ok: true; mode: 'stored' }>;
  listPresets(): PresetSummary[];
}
