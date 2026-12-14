/**
 * Incremental upload of an HLS package while FFmpeg writes it. Finished
 * segments are uploaded and deleted locally, so the temp directory holds only
 * a few segments per rendition instead of the whole package.
 *
 * @experimental HLS output (ADR 0030).
 */
import { readdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fail, isFileSdkError } from '../errors/error.js';
import { redactString } from '../redact.js';
import {
  currentTelemetry,
  type Telemetry,
  type TelemetrySpan,
} from '../telemetry/index.js';
import type { StorageDriver } from '../types/index.js';
import { hlsContentType } from './keys.js';

const SEGMENT_RE = /^seg_(\d{5})\.(?:m4s|ts)$/;
const INIT_RE = /^init(?:_\d{1,2})?\.mp4$/;
const MEDIA_PLAYLIST = 'index.m3u8';
const RENDITION_DIR_RE = /^(?:\d{2,4}p|audio)$/;

/** @experimental */
export interface SegmentUploader {
  /** Stop polling and wait for uploads in flight. Uploads nothing else. For failures and cancels. */
  stop(): Promise<void>;
  /**
   * Call after FFmpeg exited 0. Uploads the remaining segments, then init
   * segments, then each `{rendition}/index.m3u8`. Never the master playlist.
   * Rethrows the first upload error as `STORAGE_UNAVAILABLE`.
   */
  flush(): Promise<{ bytes: number; keys: string[]; segments: number }>;
  /** Upload errors seen so far (the first one is what `flush` throws). */
  errors(): unknown[];
}

interface LocalFile {
  subPath: string;
  file: string;
}

function asStorageError(error: unknown): Error {
  if (isFileSdkError(error)) return error;
  const message =
    error instanceof Error && error.message
      ? redactString(error.message)
      : 'An HLS object could not be uploaded.';
  return fail('STORAGE_UNAVAILABLE', { message });
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/**
 * Poll `outDir/{rendition}/` every `pollMs` (default 500) and upload complete
 * segments with at most `concurrency` (default 4) PUTs in flight. A segment is
 * complete when a higher-numbered segment exists in the same rendition
 * directory, or when FFmpeg has exited (`flush`). `*.tmp` names never match.
 * `onError` runs once, on the first upload error, so the caller can stop FFmpeg.
 */
export function startSegmentUploader(
  input: SegmentUploaderInput,
): SegmentUploader {
  const tel = currentTelemetry();
  if (!tel.active) return createSegmentUploader(input);
  return tracedSegmentUploader(tel, input);
}

interface SegmentUploaderInput {
  storage: StorageDriver;
  outDir: string;
  keyFor: (subPath: string) => string;
  concurrency?: number;
  pollMs?: number;
  onError?: (error: unknown) => void;
}

type Scope = <T>(fn: () => Promise<T>) => Promise<T>;

/**
 * Telemetry (ADR 0037, D14): one `filevora.hls.upload` span for the
 * uploader's lifetime. The uploader starts inside the span, so its polling
 * timers keep the span context; segment PUTs run suppressed (no span per
 * segment); `flush`/`stop` run inside the span, so init segments and media
 * playlists are ordinary `filevora.storage.put` children. The span ends when
 * the first `flush` or `stop` settles.
 */
function tracedSegmentUploader(
  tel: Telemetry,
  input: SegmentUploaderInput,
): SegmentUploader {
  let inner: SegmentUploader | undefined;
  let finish:
    ((run: (span: TelemetrySpan) => Promise<unknown>) => void) | undefined;
  let ending: Promise<unknown> | undefined;
  const requested = new Promise<(span: TelemetrySpan) => Promise<unknown>>(
    (resolve) => {
      finish = resolve;
    },
  );
  const scope: Scope = (fn) => tel.suppressed(fn);
  // `span()` runs its callback synchronously up to the first `await`, so the
  // uploader (and its first timer) is created inside the span context.
  void tel
    .span('filevora.hls.upload', {}, async (span) => {
      inner = createSegmentUploader(input, scope);
      const run = await requested;
      return run(span);
    })
    .catch(() => undefined);
  if (!inner) {
    finish?.(async () => undefined);
    return createSegmentUploader(input);
  }
  const uploader = inner;
  const end = <T>(
    work: () => Promise<T>,
    after?: (span: TelemetrySpan, result: T) => void,
  ): Promise<T> => {
    if (ending) return work();
    let settle!: {
      resolve: (value: T) => void;
      reject: (error: unknown) => void;
    };
    const result = new Promise<T>((resolve, reject) => {
      settle = { resolve, reject };
    });
    ending = result.catch(() => undefined);
    finish?.(async (span) => {
      try {
        const value = await work();
        after?.(span, value);
        settle.resolve(value);
        return value;
      } catch (error) {
        settle.reject(error);
        throw error;
      }
    });
    return result;
  };
  return {
    stop: () => end(() => uploader.stop()),
    flush: () =>
      end(
        () => uploader.flush(),
        (span, result) =>
          span.set({
            'filevora.hls.segments': result.segments,
            'filevora.bytes': result.bytes,
          }),
      ),
    errors: () => uploader.errors(),
  };
}

function createSegmentUploader(
  input: SegmentUploaderInput,
  segmentScope?: Scope,
): SegmentUploader {
  const concurrency = Math.max(1, Math.floor(input.concurrency ?? 4));
  const pollMs = Math.max(10, input.pollMs ?? 500);
  const seen = new Set<string>();
  const queue: LocalFile[] = [];
  const inFlight = new Set<Promise<void>>();
  const keys: string[] = [];
  const failures: unknown[] = [];
  let bytes = 0;
  let segments = 0;
  let polling = true;
  let scanning: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;

  const upload = async (item: LocalFile, unlinkAfter: boolean) => {
    const body = await readFile(item.file);
    const key = input.keyFor(item.subPath);
    await input.storage.putObject({
      key,
      body,
      contentType: hlsContentType(item.subPath),
    });
    bytes += body.byteLength;
    keys.push(key);
    if (unlinkAfter) await unlink(item.file).catch(() => undefined);
  };

  const remember = (error: unknown) => {
    failures.push(error);
    if (failures.length === 1) {
      polling = false;
      queue.length = 0;
      input.onError?.(error);
    }
  };

  const pump = () => {
    while (failures.length === 0 && inFlight.size < concurrency) {
      const item = queue.shift();
      if (!item) return;
      const task: Promise<void> = (
        segmentScope
          ? segmentScope(() => upload(item, true))
          : upload(item, true)
      )
        .then(() => {
          segments += 1;
        })
        .catch(remember)
        .finally(() => {
          inFlight.delete(task);
          pump();
        });
      inFlight.add(task);
    }
  };

  const drain = async () => {
    pump();
    while (inFlight.size > 0) {
      await Promise.race(inFlight);
    }
  };

  const renditionDirs = async (): Promise<string[]> =>
    (await listDir(input.outDir)).filter((name) => RENDITION_DIR_RE.test(name));

  /** Queue complete segments. `final`: FFmpeg exited, every segment is complete. */
  const scan = async (final: boolean) => {
    for (const dir of await renditionDirs()) {
      const found: Array<{ name: string; index: number }> = [];
      for (const name of await listDir(path.join(input.outDir, dir))) {
        const match = SEGMENT_RE.exec(name);
        if (match) found.push({ name, index: Number(match[1]) });
      }
      const highest = Math.max(-1, ...found.map((entry) => entry.index));
      found.sort((left, right) => left.index - right.index);
      for (const entry of found) {
        if (!final && entry.index >= highest) continue;
        const subPath = `${dir}/${entry.name}`;
        if (seen.has(subPath)) continue;
        seen.add(subPath);
        queue.push({ subPath, file: path.join(input.outDir, dir, entry.name) });
      }
    }
    pump();
  };

  const tick = () => {
    timer = undefined;
    if (!polling) return;
    scanning = scan(false)
      .catch(remember)
      .finally(() => {
        if (polling) timer = setTimeout(tick, pollMs);
      });
  };
  timer = setTimeout(tick, pollMs);

  const halt = async () => {
    polling = false;
    if (timer) clearTimeout(timer);
    timer = undefined;
    await scanning;
  };

  return {
    async stop() {
      await halt();
      queue.length = 0;
      await drain();
    },
    async flush() {
      await halt();
      if (failures.length === 0) {
        await scan(true).catch(remember);
        await drain();
      }
      if (failures.length === 0) {
        try {
          const dirs = (await renditionDirs()).sort();
          for (const dir of dirs) {
            for (const name of (
              await listDir(path.join(input.outDir, dir))
            ).sort()) {
              if (!INIT_RE.test(name)) continue;
              await upload(
                {
                  subPath: `${dir}/${name}`,
                  file: path.join(input.outDir, dir, name),
                },
                false,
              );
            }
          }
          for (const dir of dirs) {
            const file = path.join(input.outDir, dir, MEDIA_PLAYLIST);
            const names = await listDir(path.join(input.outDir, dir));
            if (!names.includes(MEDIA_PLAYLIST)) continue;
            await upload({ subPath: `${dir}/${MEDIA_PLAYLIST}`, file }, false);
          }
        } catch (error) {
          remember(error);
        }
      }
      if (failures.length > 0) throw asStorageError(failures[0]);
      return { bytes, keys: [...keys], segments };
    },
    errors() {
      return [...failures];
    },
  };
}
