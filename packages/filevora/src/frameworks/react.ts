import { useEffect, useMemo, useState } from 'react';
import type { UploadProgress, UploadState } from '../client/upload-client.js';
import type { ProcessingUpdate } from '../client/progress-stream.js';
import {
  placeholderStyle,
  placeholderTextColor,
  placeholderToDataURL,
} from '../client/placeholders/index.js';
import type {
  BulkResult,
  BulkRunState,
  GetUsageOptions,
  UsageReport,
} from '../types/index.js';
import type { Placeholder } from '../placeholders/types.js';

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

interface BulkStatusClient {
  getBulk(bulkId: string): Promise<BulkResult>;
}

const TERMINAL_BULK: ReadonlySet<BulkRunState> = new Set([
  'succeeded',
  'failed',
  'cancelled',
]);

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

/**
 * Poll `GET /bulk/:id` until the run reaches a terminal state. Renders nothing.
 */
export function useBulkOperation(
  client: BulkStatusClient,
  bulkId: string | null,
  options: { intervalMs?: number; enabled?: boolean } = {},
) {
  const intervalMs = options.intervalMs ?? 1500;
  const enabled = options.enabled !== false;
  const [result, setResult] = useState<BulkResult | null>(null);
  const [loading, setLoading] = useState(Boolean(bulkId && enabled));
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (!bulkId || !enabled) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const report = await client.getBulk(bulkId);
        if (cancelled) return;
        setResult(report);
        setError(null);
        setLoading(!TERMINAL_BULK.has(report.state));
        if (!TERMINAL_BULK.has(report.state)) {
          timer = setTimeout(poll, intervalMs);
        }
      } catch (reason: unknown) {
        if (!cancelled) {
          setError(reason);
          setLoading(false);
        }
      }
    };
    setLoading(true);
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [client, bulkId, enabled, intervalMs]);

  return { result, loading, error };
}

export type PlaceholderView = {
  src: string | null;
  backgroundColor: string;
  aspectRatio: number | null;
  textColor: string;
};

const EMPTY_PLACEHOLDER_VIEW: PlaceholderView = {
  src: null,
  backgroundColor: '#e5e5e5',
  aspectRatio: null,
  textColor: '#000000',
};

/**
 * Decode placeholder metadata for layout and a blurred preview `src`.
 * Renders nothing — wire the fields into your own markup.
 */
export function usePlaceholder(
  placeholder: Placeholder | null | undefined,
): PlaceholderView {
  return useMemo(() => {
    if (!placeholder) return EMPTY_PLACEHOLDER_VIEW;
    try {
      const { backgroundColor, aspectRatio } = placeholderStyle(placeholder);
      return {
        src: placeholderToDataURL(placeholder),
        backgroundColor,
        aspectRatio,
        textColor: placeholderTextColor(placeholder),
      };
    } catch {
      const { backgroundColor, aspectRatio } = placeholderStyle(placeholder);
      return {
        src: null,
        backgroundColor,
        aspectRatio,
        textColor: placeholderTextColor(placeholder),
      };
    }
  }, [placeholder]);
}
