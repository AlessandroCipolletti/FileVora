import type { Files } from '../server/index.js';
import { safeDownloadName } from '../security/delivery.js';
import { Readable } from 'node:stream';
import { parseRange } from './read-request.js';
import { fail, isFileSdkError } from '../errors/error.js';
import type {
  Telemetry,
  TelemetryDeliveryKind,
  TelemetrySpan,
} from '../telemetry/index.js';
import { statusClass } from '../telemetry/attributes.js';
import type { HlsDeliveryResult, Principal } from '../types/index.js';
import type { FilesHandlerOptions } from './handler-options.js';

export async function sendArchive(
  files: Files,
  token: string,
  request: Request,
  requestId: string,
): Promise<Response> {
  const opened = await files.openArchiveStream(token, {
    signal: request.signal,
  });
  const filename = safeDownloadName(opened.filename);
  const encoded = encodeURIComponent(filename);
  const headers = new Headers({
    'content-type': 'application/zip',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'content-disposition': `attachment; filename*=UTF-8''${encoded}`,
    'content-length': String(opened.contentLength),
    'x-request-id': requestId,
  });
  const body = Readable.toWeb(opened.stream) as ReadableStream;
  return new Response(body, { status: 200, headers });
}

export async function sendContent(
  files: Files,
  token: string,
  request: Request,
  requestId: string,
): Promise<Response> {
  const rangeHeader = request.headers.get('range');
  const range = rangeHeader ? parseRange(rangeHeader) : undefined;
  const opened = await files.openOriginal(
    decodeURIComponent(token),
    range,
    clientIp(request),
  );
  const headers = new Headers({
    'content-type': opened.contentType,
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, no-store',
    'content-disposition': `${opened.disposition ?? 'attachment'}; filename="${opened.fileName.replace(/"/g, '')}"`,
    'accept-ranges': 'bytes',
    'x-request-id': requestId,
  });
  if (range) {
    headers.set(
      'content-range',
      `bytes ${opened.start}-${opened.end}/${opened.total}`,
    );
    headers.set('content-length', String(opened.end - opened.start + 1));
    const bytes =
      opened.body instanceof Uint8Array ? opened.body : new Uint8Array();
    return new Response(bytes, { status: 206, headers });
  }
  headers.set('content-length', String(opened.total));
  const stream =
    opened.body instanceof Uint8Array
      ? new Response(opened.body).body
      : opened.body;
  return new Response(stream, { status: 200, headers });
}

/**
 * `/content/hls/{token}/{subPath}`. The sub-path is matched raw (never
 * percent-decoded) against the package allowlist by the service, so `%2F`,
 * `%2e%2e`, `//`, or any other encoding never reaches storage.
 */
export const HLS_PRIVATE_RE =
  /^\/content\/hls\/([A-Za-z0-9_\-.]{20,1024})\/(.+)$/;

/** `/public/{fileId}/hls/{subPath}`. The bare `/public/{fileId}/hls` stays on the `/public/:fileId/:version` route. */
export const HLS_PUBLIC_RE = /^\/public\/([^/]+)\/hls\/(.*)$/;

function isHlsPackageSignal(error: unknown): boolean {
  return (
    isFileSdkError(error) &&
    error.code === 'DELIVERY_NOT_FOUND' &&
    error.context?.hlsPackage === true
  );
}

export function hlsNotFound() {
  return fail('DELIVERY_NOT_FOUND', {
    message: 'The path is not part of an HLS package.',
  });
}

/** Range applies to segments and init files; playlists are always sent whole. */
function hlsRange(
  request: Request,
  subPath: string,
): { start: number; end?: number } | undefined {
  const header = request.headers.get('range');
  if (!header || subPath.endsWith('.m3u8')) return undefined;
  return parseRange(header);
}

/** `.m3u8` paths are playlists; everything else (segments, init files) is `hls_segment`. */
export function hlsKind(subPath: string): TelemetryDeliveryKind {
  return subPath.endsWith('.m3u8') ? 'hls_playlist' : 'hls_segment';
}

/**
 * `filevora.delivery.count` and `filevora.delivery.bytes` for a served
 * delivery response (D17/D18), recorded here once per HTTP request (direct
 * SDK `open*` calls are not requests and do not count). Suppressed HLS
 * segments count too: suppression only stops spans. The final kind comes
 * from the response: an inline `/content` response is `proxy`, the
 * `/public/{id}/hls` 302 is `redirect`. Bytes are the `Content-Length` of a
 * 200/206 body (not HEAD); a 302 to storage counts none.
 */
export function delivered(
  tel: Telemetry,
  kind: TelemetryDeliveryKind,
  request: Request,
  response: Response,
): Response {
  if (!tel.metering) return response;
  try {
    let final = kind;
    if (
      kind === 'content' &&
      response.headers.get('content-disposition')?.startsWith('inline')
    ) {
      final = 'proxy';
    } else if (kind === 'public' && response.status === 302) {
      final = 'redirect';
    }
    countDelivery(tel, final, response.status);
    if (
      (response.status === 200 || response.status === 206) &&
      request.method !== 'HEAD'
    ) {
      const length = Number(response.headers.get('content-length'));
      if (Number.isSafeInteger(length) && length > 0) {
        tel.count('filevora.delivery.bytes', length, {
          'filevora.delivery.kind': final,
        });
      }
    }
  } catch {
    // Telemetry never changes the response.
  }
  return response;
}

export function countDelivery(
  tel: Telemetry,
  kind: TelemetryDeliveryKind,
  status: number,
): void {
  if (!tel.metering) return;
  tel.count('filevora.delivery.count', 1, {
    'filevora.delivery.kind': kind,
    'filevora.status_class': statusClass(status),
  });
}

/**
 * One `filevora.delivery.serve` span for a token/public route (D8), reused by
 * the service method the sender calls. The span ends when the `Response` is
 * returned (time to response headers); a streamed body continues afterwards.
 * HLS segment/init requests do not come here unless `segmentSpans` (D14): the
 * routes run them suppressed, which also keeps child spans (storage) quiet.
 */
export function served(
  tel: Telemetry,
  route: string,
  kind: TelemetryDeliveryKind,
  fileId: string | null,
  run: (span: TelemetrySpan) => Promise<Response>,
): Promise<Response> {
  return tel.serveSpan(
    kind,
    () => ({ 'filevora.route': route, 'filevora.file.id': fileId }),
    run,
  );
}

export async function sendHlsPrivate(
  files: Files,
  token: string,
  subPath: string,
  request: Request,
  requestId: string,
): Promise<Response> {
  return sendHls(
    await files.openHlsPrivate(token, subPath, hlsRange(request, subPath)),
    request,
    requestId,
  );
}

export async function sendHlsPublic(
  files: Files,
  fileId: string,
  subPath: string,
  request: Request,
  requestId: string,
): Promise<Response> {
  return sendHls(
    await files.openHlsPublic(fileId, subPath, hlsRange(request, subPath)),
    request,
    requestId,
  );
}

/** No content-disposition: players fetch these objects inline. */
function sendHls(
  result: HlsDeliveryResult,
  request: Request,
  requestId: string,
): Response {
  const headers = new Headers({
    'cache-control': result.cacheControl,
    'x-content-type-options': 'nosniff',
    'x-request-id': requestId,
  });
  if (result.kind === 'redirect') {
    headers.set('location', result.location);
    return new Response(null, { status: 302, headers });
  }
  headers.set('content-type', result.contentType);
  headers.set('content-length', String(result.contentLength));
  if (result.contentRange) headers.set('content-range', result.contentRange);
  if (result.acceptRanges) headers.set('accept-ranges', result.acceptRanges);
  if (request.method === 'HEAD') {
    if (!(result.body instanceof Uint8Array)) {
      void result.body.cancel().catch(() => undefined);
    }
    return new Response(null, { status: result.status, headers });
  }
  const body =
    result.body instanceof Uint8Array
      ? new Response(result.body).body
      : result.body;
  return new Response(body, { status: result.status, headers });
}

function clientIp(request: Request): string | undefined {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0]?.trim() || undefined;
  return request.headers.get('x-real-ip') ?? undefined;
}

/** `/public/:fileId/:version`, or the 302 to the master playlist of an HLS package. */
export async function sendPublicOrHls(
  files: Files,
  fileId: string,
  version: string,
  request: Request,
  requestId: string,
  span: TelemetrySpan,
): Promise<Response> {
  try {
    return await sendPublic(files, fileId, version, request, requestId);
  } catch (error) {
    // `/public/{fileId}/hls` of an HLS package: the master playlist,
    // relative to this path. A pre-1.4 custom version named `hls` is
    // served above exactly as before.
    if (version !== 'hls' || !isHlsPackageSignal(error)) throw error;
    if (span.recording) span.set({ 'filevora.delivery.kind': 'redirect' });
    return new Response(null, {
      status: 302,
      headers: {
        location: 'hls/master.m3u8',
        'cache-control': 'public, max-age=60',
        'x-content-type-options': 'nosniff',
        'x-request-id': requestId,
      },
    });
  }
}

async function sendPublic(
  files: Files,
  assetId: string,
  version: string,
  request: Request,
  requestId: string,
): Promise<Response> {
  const rangeHeader = request.headers.get('range');
  const range = rangeHeader ? parseRange(rangeHeader) : undefined;
  const opened = await files.openPublic(assetId, version, range);
  const headers = new Headers({
    'content-type': opened.contentType,
    'x-content-type-options': 'nosniff',
    'cache-control': 'public, max-age=60',
    'content-disposition': `inline; filename="${opened.fileName.replace(/"/g, '')}"`,
    'accept-ranges': 'bytes',
    'x-request-id': requestId,
  });
  if (range) {
    headers.set(
      'content-range',
      `bytes ${opened.start}-${opened.end}/${opened.total}`,
    );
    headers.set('content-length', String(opened.end - opened.start + 1));
    const bytes =
      opened.body instanceof Uint8Array ? opened.body : new Uint8Array();
    return new Response(bytes, { status: 206, headers });
  }
  headers.set('content-length', String(opened.total));
  const stream =
    opened.body instanceof Uint8Array
      ? new Response(opened.body).body
      : opened.body;
  return new Response(stream, { status: 200, headers });
}

export function json(
  body: unknown,
  status: number,
  requestId: string,
  extra?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-request-id': requestId,
      ...extra,
    },
  });
}

/** SSE id for an event: the `after` cursor that resumes right after it. */
function sseEventId(event: { createdAt: string; id: string }): string {
  return Buffer.from(
    JSON.stringify({ createdAt: event.createdAt, id: event.id }),
    'utf8',
  ).toString('base64url');
}

const SSE_HEARTBEAT_MS = 15_000;

/**
 * `GET /events/stream`: the tenant event log as Server-Sent Events. Each
 * message carries `id: <cursor>`, so a reconnecting EventSource resumes from
 * `Last-Event-ID` without gaps (the header wins over `?after=`). The cursor is
 * validated before the stream opens, so an expired one still answers 410.
 */
export async function streamEvents(
  options: FilesHandlerOptions,
  request: Request,
  ctx: { principal: Principal },
  requestId: string,
  tel: Telemetry,
): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const after =
    request.headers.get('last-event-id')?.trim() ||
    params.get('after')?.trim() ||
    undefined;
  const typesRaw = params.get('types')?.trim();
  const types = typesRaw
    ? typesRaw
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
    : undefined;
  const fileId = params.get('fileId')?.trim() || undefined;
  const filter = {
    ...(after ? { after } : {}),
    ...(types && types.length > 0 ? { types } : {}),
    ...(fileId ? { fileId } : {}),
  };
  // Throws EVENTS_CURSOR_EXPIRED (410) / LIST_QUERY_INVALID before streaming.
  // Part of the `filevora.events.stream` setup span: no separate read span.
  await tel.suppressed(() =>
    options.files.listEvents(ctx, { ...filter, limit: 1 }),
  );
  const encoder = new TextEncoder();
  const stop = new AbortController();
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    // The polling loop outlives the setup span: no Filevora spans (D13).
    start: (controller) =>
      tel.suppressed(async () => {
        const send = (chunk: string) => {
          if (!closed) controller.enqueue(encoder.encode(chunk));
        };
        send(': connected\n\n');
        heartbeat = setInterval(
          () => send(': keepalive\n\n'),
          SSE_HEARTBEAT_MS,
        );
        heartbeat.unref?.();
        try {
          for await (const event of options.files.watchEvents(ctx, {
            ...filter,
            intervalMs: 1_000,
            signal: stop.signal,
          })) {
            send(
              `id: ${sseEventId(event)}\ndata: ${JSON.stringify(event)}\n\n`,
            );
          }
        } catch (error) {
          if (!stop.signal.aborted) {
            const message =
              error instanceof Error ? error.message : 'event stream failed';
            send(
              `event: error\ndata: ${JSON.stringify({
                ...(isFileSdkError(error) ? { code: error.code } : {}),
                message,
              })}\n\n`,
            );
          }
        } finally {
          if (heartbeat) clearInterval(heartbeat);
          if (!closed) {
            closed = true;
            controller.close();
          }
        }
      }),
    cancel() {
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      stop.abort();
    },
  });
  request.signal?.addEventListener('abort', () => stop.abort(), { once: true });
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      'x-request-id': requestId,
    },
  });
}
