import { useEffect, useState } from 'react';
import type { UploadProgress, UploadState } from '../client/upload-client.js';
import type { ProcessingUpdate } from '../client/progress-stream.js';
import type { GetUsageOptions, UsageReport } from '../types/index.js';

interface UploadLike {
  upload(
    file: File,
    options?: { describe?: boolean },
  ): {
    on(event: 'progress', listener: (progress: UploadProgress) => void): void;
    on(event: 'state', listener: (state: UploadState) => void): void;
    complete(): Promise<{ id: string }>;
  };
  uploadDirect(
    file: Blob & { name?: string },
    init: {
      mimeType: string;
      mode?: 'single' | 'multipart';
      describe?: boolean;
      onProgress?: (progress: UploadProgress) => void;
    },
  ): Promise<{ id: string }>;
  watchProcessing(
    fileId: string,
    listener: (update: ProcessingUpdate) => void,
    watch?: { signal?: AbortSignal },
  ): Promise<void>;
}

interface UsageClient {
  getUsage(opts?: GetUsageOptions): Promise<UsageReport>;
}

/** State for an upload. Renders nothing. The app draws the UI. */
export function useUpload(client: UploadLike) {
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [state, setState] = useState<UploadState>('queued');
  const [error, setError] = useState<unknown>(null);
  const [fileId, setFileId] = useState<string | null>(null);

  function start(file: File, options?: { describe?: boolean }) {
    setError(null);
    const task = client.upload(file, options);
    task.on('progress', setProgress);
    task.on('state', setState);
    return task.complete().then(
      (record) => {
        setFileId(record.id);
        return record;
      },
      (reason: unknown) => {
        setError(reason);
        throw reason;
      },
    );
  }

  function uploadToS3(
    file: Blob & { name?: string },
    mimeType: string,
    options?: { describe?: boolean },
  ) {
    setError(null);
    setState('uploading');
    return client
      .uploadDirect(file, {
        mimeType,
        onProgress: setProgress,
        ...(options?.describe !== undefined
          ? { describe: options.describe }
          : {}),
      })
      .then(
        (record) => {
          setState('completed');
          setFileId(record.id);
          return record;
        },
        (reason: unknown) => {
          setState('failed');
          setError(reason);
          throw reason;
        },
      );
  }

  return { start, uploadToS3, progress, state, error, fileId };
}

/** Processing updates for one file. Renders nothing. */
export function useFileProgress(client: UploadLike, fileId: string | null) {
  const [update, setUpdate] = useState<ProcessingUpdate | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    if (!fileId) return;
    const controller = new AbortController();
    client
      .watchProcessing(fileId, setUpdate, { signal: controller.signal })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason);
      });
    return () => controller.abort();
  }, [client, fileId]);
  return { update, error };
}

/**
 * Load `GET /usage` for the authenticated tenant (optional owner scope).
 * Renders nothing — the host draws the storage bar.
 */
export function useUsage(client: UsageClient, options: GetUsageOptions = {}) {
  const [usage, setUsage] = useState<UsageReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [tick, setTick] = useState(0);
  const ownerId = options.ownerId;
  const fresh = options.fresh;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    client
      .getUsage({
        ...(ownerId ? { ownerId } : {}),
        ...(fresh ? { fresh: true } : {}),
      })
      .then(
        (report) => {
          if (!cancelled) {
            setUsage(report);
            setLoading(false);
          }
        },
        (reason: unknown) => {
          if (!cancelled) {
            setError(reason);
            setLoading(false);
          }
        },
      );
    return () => {
      cancelled = true;
    };
  }, [client, ownerId, fresh, tick]);

  function refresh() {
    setTick((value) => value + 1);
  }

  return { usage, loading, error, refresh };
}
