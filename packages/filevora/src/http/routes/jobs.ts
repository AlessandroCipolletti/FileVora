import type { DispatchContext } from '../dispatch-context.js';
import { fail } from '../../errors/error.js';
import { json, streamEvents } from '../send-content.js';
import { asRecord, readJson } from '../read-request.js';

async function handleListJobs(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'list-jobs')) throw fail('NOT_FOUND', { requestId });

  const params = new URL(request.url).searchParams;
  const stateRaw = params.get('state')?.trim();
  const type = params.get('type')?.trim() || undefined;
  const fileId = params.get('fileId')?.trim() || undefined;
  const since = params.get('since')?.trim() || undefined;
  const cursor = params.get('cursor')?.trim() || undefined;
  const limitRaw = params.get('limit');
  const limit = limitRaw ? Number(limitRaw) : undefined;
  return json(
    await options.files.listJobs(ctx, {
      ...(stateRaw
        ? {
            state: stateRaw.includes(',')
              ? (stateRaw.split(',').map((s) => s.trim()) as never)
              : (stateRaw as never),
          }
        : {}),
      ...(type ? { type } : {}),
      ...(fileId ? { fileId } : {}),
      ...(since ? { since } : {}),
      ...(cursor ? { cursor } : {}),
      ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
    }),
    200,
    requestId,
  );
}

async function handleRetryJobs(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'retry-jobs')) throw fail('NOT_FOUND', { requestId });

  const body = asRecord(await readJson(request).catch(() => ({})));
  return json(
    await options.files.retryJobs(
      {
        ...(typeof body.type === 'string' ? { type: body.type } : {}),
        ...(typeof body.errorCode === 'string'
          ? { errorCode: body.errorCode }
          : {}),
        ...(typeof body.since === 'string' ? { since: body.since } : {}),
        ...(typeof body.fileId === 'string' ? { fileId: body.fileId } : {}),
        ...(body.state !== undefined ? { state: body.state as never } : {}),
      },
      ctx,
      {
        ...(body.dryRun === true ? { dryRun: true } : {}),
        ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
      },
    ),
    200,
    requestId,
  );
}

async function handleGetJob(http: DispatchContext): Promise<Response> {
  const { options, route, requestId, ctx } = http;
  if (!(route.name === 'get-job' && route.jobId))
    throw fail('NOT_FOUND', { requestId });

  return json(await options.files.getJob(route.jobId, ctx), 200, requestId);
}

async function handleRetryJob(http: DispatchContext): Promise<Response> {
  const { options, route, requestId, ctx } = http;
  if (!(route.name === 'retry-job' && route.jobId))
    throw fail('NOT_FOUND', { requestId });

  return json(await options.files.retryJob(route.jobId, ctx), 200, requestId);
}

async function handleCancelJob(http: DispatchContext): Promise<Response> {
  const { options, route, requestId, ctx } = http;
  if (!(route.name === 'cancel-job' && route.jobId))
    throw fail('NOT_FOUND', { requestId });

  return json(await options.files.cancelJob(route.jobId, ctx), 200, requestId);
}

async function handleListEvents(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'list-events')) throw fail('NOT_FOUND', { requestId });

  const params = new URL(request.url).searchParams;
  const after = params.get('after')?.trim() || undefined;
  const typesRaw = params.get('types')?.trim();
  const fileId = params.get('fileId')?.trim() || undefined;
  const limitRaw = params.get('limit');
  const waitRaw = params.get('wait');
  const limit = limitRaw ? Number(limitRaw) : undefined;
  const waitSeconds = waitRaw ? Number(waitRaw) : undefined;
  return json(
    await options.files.listEvents(ctx, {
      ...(after ? { after } : {}),
      ...(typesRaw
        ? {
            types: typesRaw
              .split(',')
              .map((t) => t.trim())
              .filter(Boolean),
          }
        : {}),
      ...(fileId ? { fileId } : {}),
      ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
      ...(waitSeconds !== undefined && Number.isFinite(waitSeconds)
        ? { waitMs: Math.max(0, waitSeconds) * 1000 }
        : {}),
    }),
    200,
    requestId,
  );
}

async function handleStreamEvents(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, tel, ctx } = http;
  if (!(route.name === 'stream-events')) throw fail('NOT_FOUND', { requestId });

  return streamEvents(options, request, ctx, requestId, tel);
}

async function handleReprocess(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'reprocess' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

  const body = asRecord(await readJson(request).catch(() => ({})));
  return json(
    await options.files.reprocessFile(
      route.fileId,
      {
        ...(typeof body.preset === 'string' ? { preset: body.preset } : {}),
        ...(body.onlyFailed === false ? { onlyFailed: false } : {}),
        ...(body.describe === true ? { describe: true } : {}),
        ...(body.placeholdersOnly === true ? { placeholdersOnly: true } : {}),
        ...(body.smartCropOnly === true ? { smartCropOnly: true } : {}),
      },
      ctx,
    ),
    202,
    requestId,
  );
}

export const jobsRouteHandlers: Record<
  string,
  (http: DispatchContext) => Promise<Response>
> = {
  'list-jobs': handleListJobs,
  'retry-jobs': handleRetryJobs,
  'get-job': handleGetJob,
  'retry-job': handleRetryJob,
  'cancel-job': handleCancelJob,
  'list-events': handleListEvents,
  'stream-events': handleStreamEvents,
  reprocess: handleReprocess,
};
