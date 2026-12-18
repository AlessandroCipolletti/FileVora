import type { DoctorReport } from '../diagnostics/doctor.js';
import {
  listPresets as listPresetSummaries,
  type PresetSummary,
} from '../presets/catalog.js';
import type { ProgressEvent } from '../progress/event.js';
import type { RequestContext } from './request-context.js';
import type { ServiceHandle } from './service-runtime.js';
import {
  DESCRIPTION_STREAM_TIMEOUT_MS,
  type PartRow,
  type WatchProgressOptions,
} from './service-model.js';
import { descriptionProgress } from '../progress/description.js';
import { filesOptionsFromResolved } from '../worker/supervisor.js';
import { markFocusJsonColumn } from '../metadata/focus-column.js';
import { markVersionMetadataColumn } from '../metadata/version-columns.js';
import { nowIso } from '../ids.js';
import { pause, sharedDownloadProgress } from './service-helpers.js';
import { readProcessingProgress } from '../queue/processing-queue.js';
import { resolveSnapshotPlaceholder } from '../placeholders/step.js';
import { streamsDetailedProgress } from '../progress/estimate.js';

export async function uploadPercent(
  rt: ServiceHandle,
  fileId: string,
): Promise<number | null> {
  try {
    const session = await (
      await rt.db()
    ).get<{ id: string; part_count: number }>(
      'SELECT * FROM upload_sessions WHERE file_id = ?',
      [fileId],
    );
    if (!session?.part_count) return null;
    const parts = await (
      await rt.db()
    ).all<PartRow>('SELECT * FROM upload_parts WHERE upload_session_id = ?', [
      session.id,
    ]);
    return Math.min(100, Math.round((parts.length / session.part_count) * 100));
  } catch {
    return null;
  }
}

export async function progressVersions(
  rt: ServiceHandle,
  fileId: string,
  baseUrl: string,
  ctx: RequestContext,
): Promise<ProgressEvent['versions']> {
  const delivery = await rt.mintDeliveryUrls(fileId, { baseUrl }, ctx);
  const versions: NonNullable<ProgressEvent['versions']> = {};
  if (delivery.original) {
    versions._original = {
      version: '_original',
      status: 'ready',
      url: delivery.original.url,
      mime: delivery.original.mimeType,
      bytes: delivery.original.bytes,
    };
  }
  for (const [name, variant] of Object.entries(delivery.variants)) {
    versions[name] = {
      version: name,
      status: 'ready',
      url: variant.url,
      mime: variant.mimeType,
      bytes: variant.bytes,
      ...(variant.hls ? { hls: variant.hls } : {}),
    };
  }
  return versions;
}

export async function processingSnapshot(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
  opts?: { baseUrl?: string },
): Promise<ProgressEvent> {
  return rt.traced(ctx, 'job.read', { 'filevora.file.id': fileId }, () =>
    rt.snapshotProgress(fileId, ctx, opts),
  );
}

export async function snapshotProgress(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
  opts?: { baseUrl?: string },
): Promise<ProgressEvent> {
  const record = await rt.readFile(fileId, ctx);
  const jobId = record.metadata.filevoraJobId ?? null;
  const errorCode =
    record.metadata.filevoraImportError ?? record.metadata.filevoraSafetyError;
  const base = {
    schemaVersion: 1 as const,
    fileId: record.id,
    parentId: record.parentId ?? null,
    jobId,
  };
  const description = descriptionProgress({
    status: record.description?.status,
    processingState: record.processingState,
  });
  const withDescription = description ? { description } : {};
  if (
    record.metadata.filevoraSource === 'remote-url' &&
    record.uploadState !== 'verified'
  ) {
    const progress =
      rt.remoteProgress.get(fileId) ?? (await sharedDownloadProgress(fileId));
    const failed = record.processingState === 'failed';
    const total = progress?.total ?? null;
    const received = progress?.received ?? 0;
    return {
      ...base,
      state: failed ? 'failed' : 'downloading',
      phase: 'download',
      percentage:
        total && total > 0
          ? Math.min(100, Math.round((received / total) * 100))
          : null,
      etaMs: null,
      quiet: false,
      terminal: failed,
      ...(errorCode ? { errorCode } : {}),
      ...withDescription,
    };
  }
  if (
    record.uploadState === 'uploading' ||
    record.uploadState === 'authorized'
  ) {
    return {
      ...base,
      phase: 'upload',
      state: record.uploadState,
      percentage: await rt.uploadPercent(record.id),
      etaMs: null,
      quiet: false,
      terminal: false,
      ...withDescription,
    };
  }
  const progress = await readProcessingProgress(fileId);
  const quiet = !streamsDetailedProgress(record.detectedMime);
  const failed = record.processingState === 'failed';
  const terminal =
    record.processingState === 'none' ||
    record.processingState === 'ready' ||
    record.processingState === 'partially_ready' ||
    failed ||
    record.processingState === 'quarantined' ||
    record.processingState === 'deleted';
  const versions =
    terminal && record.uploadState === 'verified' && !failed && opts?.baseUrl
      ? await rt.progressVersions(record.id, opts.baseUrl, ctx)
      : undefined;
  const placeholder =
    record.uploadState === 'verified'
      ? await resolveSnapshotPlaceholder(await rt.db(), record.id)
      : undefined;
  return {
    ...base,
    phase: 'processing',
    state: record.processingState,
    percentage:
      progress.ratio == null ? null : Math.round(progress.ratio * 100),
    etaMs: quiet ? null : progress.etaMs,
    quiet,
    terminal,
    ...(errorCode ? { errorCode } : {}),
    ...(versions ? { versions } : {}),
    ...(placeholder !== undefined ? { placeholder } : {}),
    ...withDescription,
  };
}

/**
 * Yield each changed progress snapshot until the terminal one. Quiet
 * (image and document) jobs yield only the terminal event. This is the
 * stream `GET /files/:fileId/progress` sends as SSE.
 */
export async function* watchProgress(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
  opts: WatchProgressOptions = {},
): AsyncGenerator<ProgressEvent, void, undefined> {
  const intervalMs = opts.intervalMs ?? 100;
  const descriptionWaitMs =
    opts.descriptionTimeoutMs ?? DESCRIPTION_STREAM_TIMEOUT_MS;
  let previous = '';
  let processingDoneAt: number | null = null;
  const tel = rt.tel;
  const snapshotOpts = opts.baseUrl ? { baseUrl: opts.baseUrl } : {};
  // Telemetry (D13): the first snapshot is the `filevora.job.read` span
  // (what `GET /files/:fileId/progress` records); later polls are
  // suppressed, so a long watch never emits a span per poll.
  let first = true;
  while (!opts.signal?.aborted) {
    const snapshot = !tel.active
      ? await rt.snapshotProgress(fileId, ctx, snapshotOpts)
      : first
        ? await rt.processingSnapshot(fileId, ctx, snapshotOpts)
        : await tel.suppressed(() =>
            rt.snapshotProgress(fileId, ctx, snapshotOpts),
          );
    first = false;
    const line = JSON.stringify(snapshot);
    const placeholderUpdate =
      snapshot.placeholder !== undefined && snapshot.placeholder !== null;
    if (
      line !== previous &&
      (!snapshot.quiet || snapshot.terminal || placeholderUpdate)
    ) {
      previous = line;
      yield snapshot;
    }
    if (snapshot.terminal) {
      // Assets that asked for a description keep the stream open until it is terminal.
      if (!snapshot.description || snapshot.description.terminal) return;
      processingDoneAt ??= Date.now();
      // A description that was never queued must not hold the stream open forever.
      if (Date.now() - processingDoneAt >= descriptionWaitMs) return;
    }
    await pause(intervalMs, opts.signal);
  }
}

export async function touch(
  rt: ServiceHandle,
  fileId: string,
  ctx: RequestContext,
): Promise<void> {
  await rt.readFile(fileId, ctx);
  const now = nowIso();
  await (
    await rt.db()
  ).run('UPDATE files SET last_touch_at = ?, updated_at = ? WHERE id = ?', [
    now,
    now,
    fileId,
  ]);
}

/** The `filevora doctor` report for this instance's config. `GET /health` serves it. */
export async function doctor(rt: ServiceHandle): Promise<DoctorReport> {
  const { runDoctor } = await import('../diagnostics/doctor.js');
  const options = filesOptionsFromResolved(rt.config);
  // The worker options carry telemetry flags only; the doctor's provider
  // check needs this instance's explicit providers too.
  const { tracerProvider, meterProvider } = rt.config.telemetry ?? {};
  if (options.telemetry && (tracerProvider || meterProvider)) {
    options.telemetry = {
      ...options.telemetry,
      ...(tracerProvider ? { tracerProvider } : {}),
      ...(meterProvider ? { meterProvider } : {}),
    };
  }
  return runDoctor(options);
}

/** Create the Filevora tables in the host database, like `filevora migrate`. Stored mode only. */
export async function migrate(
  rt: ServiceHandle,
): Promise<{ ok: true; mode: 'stored' }> {
  const { migrateHost } = await import('../metadata/migrate-host.js');
  await migrateHost(rt.config);
  // This instance's open connection now sees the 1.4.0 columns too.
  if (rt.sql) {
    markVersionMetadataColumn(rt.sql);
    markFocusJsonColumn(rt.sql);
  }
  return { ok: true, mode: 'stored' };
}

/** Built-in presets plus the custom presets in this instance's config. */
export function listPresets(rt: ServiceHandle): PresetSummary[] {
  return listPresetSummaries(rt.config.presets);
}
