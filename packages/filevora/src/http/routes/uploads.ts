import type { DispatchContext } from '../dispatch-context.js';
import { fail } from '../../errors/error.js';
import {
  asRecord,
  attrsField,
  booleanField,
  numberField,
  optionalParentId,
  parentInput,
  readBytes,
  readJson,
  stringField,
  webhookFrom,
} from '../read-request.js';
import { json } from '../send-content.js';
import type { TransformRequest } from '../../server/index.js';
import { isDeduplicatedCreateUpload } from '../../types/index.js';

async function handleDirectUpload(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'direct-upload')) throw fail('NOT_FOUND', { requestId });

  const body = asRecord(await readJson(request));
  const filename = stringField(body, 'filename') ?? '';
  const mimeType = stringField(body, 'mimeType') ?? '';
  const bytes = numberField(body, 'bytes') ?? Number.NaN;
  const mode =
    body.mode === 'single' || body.mode === 'multipart' ? body.mode : undefined;
  const preset = stringField(body, 'preset');
  return json(
    await options.files.createDirectUpload(
      {
        filename,
        mimeType,
        bytes,
        ...(mode ? { mode } : {}),
        ...(preset ? { preset } : {}),
        ...(booleanField(body, 'describe') !== undefined
          ? { describe: booleanField(body, 'describe') }
          : {}),
        ...(attrsField(body) ? { attrs: attrsField(body) } : {}),
        ...parentInput(body),
      },
      ctx,
    ),
    201,
    requestId,
  );
}

async function handleDirectComplete(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'direct-complete' && route.uploadId))
    throw fail('NOT_FOUND', { requestId });

  const body = asRecord(await readJson(request));
  const parts = Array.isArray(body.parts)
    ? body.parts.flatMap((part) => {
        if (!part || typeof part !== 'object') return [];
        const record = part as { partNumber?: unknown; etag?: unknown };
        if (
          typeof record.partNumber !== 'number' ||
          typeof record.etag !== 'string'
        ) {
          return [];
        }
        return [{ partNumber: record.partNumber, etag: record.etag }];
      })
    : undefined;
  return json(
    await options.files.completeDirectUpload(
      route.uploadId,
      {
        ...(parts ? { parts } : {}),
        ...(booleanField(body, 'describe') !== undefined
          ? { describe: booleanField(body, 'describe') }
          : {}),
      },
      ctx,
    ),
    200,
    requestId,
  );
}

async function handlePdfMerge(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'pdf-merge')) throw fail('NOT_FOUND', { requestId });

  const body = asRecord(await readJson(request));
  const fileIds = Array.isArray(body.fileIds)
    ? body.fileIds.filter((item): item is string => typeof item === 'string')
    : [];
  return json(
    await options.files.mergePdfs(
      fileIds,
      ctx,
      booleanField(body, 'describe'),
      optionalParentId(body),
    ),
    202,
    requestId,
  );
}

async function handlePdfSplit(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'pdf-split' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

  const body = asRecord(await readJson(request));
  const ranges = Array.isArray(body.ranges)
    ? body.ranges.map((range) =>
        Array.isArray(range)
          ? range.filter((page): page is number => typeof page === 'number')
          : [],
      )
    : [];
  return json(
    await options.files.splitPdf(
      route.fileId,
      ranges,
      ctx,
      booleanField(body, 'describe'),
      optionalParentId(body),
    ),
    202,
    requestId,
  );
}

async function handleDescribe(http: DispatchContext): Promise<Response> {
  const { options, route, requestId, ctx } = http;
  if (!(route.name === 'describe' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

  return json(
    await options.files.describeFile(route.fileId, ctx),
    202,
    requestId,
  );
}

async function handleTransform(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'transform' && route.fileId))
    throw fail('NOT_FOUND', { requestId });

  const body = await readJson(request);
  return json(
    await options.files.transform(route.fileId, body as TransformRequest, ctx),
    202,
    requestId,
  );
}

async function handleFromUrl(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'from-url')) throw fail('NOT_FOUND', { requestId });

  const body = await readJson(request);
  const record = asRecord(body);
  const url = stringField(record, 'url') ?? '';
  const webhook = webhookFrom(record.webhook);
  const preset = stringField(record, 'preset');
  const visibility =
    record.visibility === 'public' || record.visibility === 'private'
      ? record.visibility
      : undefined;
  return json(
    await options.files.createFromUrl(
      {
        url,
        ...(webhook ? { webhook } : {}),
        ...(preset ? { preset } : {}),
        ...(visibility ? { visibility } : {}),
        ...(booleanField(record, 'describe') !== undefined
          ? { describe: booleanField(record, 'describe') }
          : {}),
        ...(attrsField(record) ? { attrs: attrsField(record) } : {}),
        ...parentInput(record),
      },
      ctx,
    ),
    202,
    requestId,
  );
}

async function handleCreateText(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'create-text')) throw fail('NOT_FOUND', { requestId });

  const record = asRecord(await readJson(request));
  const text = stringField(record, 'text') ?? '';
  const name = stringField(record, 'name');
  const visibility =
    record.visibility === 'public' || record.visibility === 'private'
      ? record.visibility
      : undefined;
  return json(
    await options.files.createTextFile(
      {
        text,
        ...(name ? { name } : {}),
        ...(visibility ? { visibility } : {}),
        ...(attrsField(record) ? { attrs: attrsField(record) } : {}),
        ...parentInput(record),
      },
      ctx,
    ),
    201,
    requestId,
  );
}

async function handleCreateUpload(http: DispatchContext): Promise<Response> {
  const {
    options,
    request,
    principal,
    route,
    basePath,
    origin,
    requestId,
    ctx,
  } = http;
  if (!(route.name === 'create-upload')) throw fail('NOT_FOUND', { requestId });

  const body = await readJson(request);
  const record = asRecord(body);
  const filename = stringField(record, 'filename') ?? '';
  const mimeType = stringField(record, 'mimeType') ?? '';
  const bytes = numberField(record, 'bytes') ?? Number.NaN;
  if (!filename || !mimeType || Number.isNaN(bytes)) {
    throw fail('INVALID_CONFIG', {
      message: 'filename, mimeType, and bytes are required.',
      requestId,
    });
  }
  const upload = await options.files.createUpload(
    {
      filename,
      mimeType,
      bytes,
      ...(typeof record.checksum === 'string'
        ? { checksum: record.checksum }
        : {}),
      ...(typeof record.idempotencyKey === 'string'
        ? { idempotencyKey: record.idempotencyKey }
        : {}),
      ...(typeof record.preset === 'string' ? { preset: record.preset } : {}),
      ...(booleanField(record, 'describe') !== undefined
        ? { describe: booleanField(record, 'describe') }
        : {}),
      ...(record.metadata && typeof record.metadata === 'object'
        ? { metadata: record.metadata as Record<string, string> }
        : {}),
      ...(record.visibility === 'public' || record.visibility === 'private'
        ? { visibility: record.visibility }
        : {}),
      ...(webhookFrom(record.webhook)
        ? { webhook: webhookFrom(record.webhook) }
        : {}),
      ...(record.onDuplicate === 'store' ||
      record.onDuplicate === 'share' ||
      record.onDuplicate === 'return-existing'
        ? { onDuplicate: record.onDuplicate }
        : {}),
      ...parentInput(record),
    },
    ctx,
  );
  if (isDeduplicatedCreateUpload(upload)) {
    return json(upload, 200, requestId);
  }
  const prefix = `${origin}${basePath}`;
  return json(
    {
      ...upload,
      partUrlTemplate: `${prefix}/uploads/${upload.id}/parts/{partNumber}`,
      completeUrl: `${prefix}/uploads/${upload.id}/complete`,
      partUrls: await options.files.partUploadUrls(upload.id, { principal }),
    },
    201,
    requestId,
  );
}

async function handleGetUpload(http: DispatchContext): Promise<Response> {
  const { options, route, requestId, ctx } = http;
  if (!(route.name === 'get-upload' && route.uploadId))
    throw fail('NOT_FOUND', { requestId });

  return json(
    await options.files.getUpload(route.uploadId, ctx),
    200,
    requestId,
  );
}

async function handleWritePart(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'write-part' && route.uploadId && route.partNumber))
    throw fail('NOT_FOUND', { requestId });

  const upload = await options.files.getUpload(route.uploadId, ctx);
  const body = await readBytes(request, upload.partSize);
  const part = await options.files.writePart(
    route.uploadId,
    route.partNumber,
    body,
    ctx,
  );
  return json(part, 200, requestId, { etag: part.etag });
}

async function handleComplete(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'complete' && route.uploadId))
    throw fail('NOT_FOUND', { requestId });

  const body = await readJson(request).catch(() => ({}));
  const record = asRecord(body);
  const file = await options.files.completeUpload(
    route.uploadId,
    {
      ...(Array.isArray(record.parts)
        ? {
            parts: record.parts as Array<{
              partNumber: number;
              etag: string;
            }>,
          }
        : {}),
      ...(typeof record.checksum === 'string'
        ? { checksum: record.checksum }
        : {}),
    },
    ctx,
  );
  return json({ file }, 200, requestId);
}

async function handleAbort(http: DispatchContext): Promise<Response> {
  const { options, route, requestId, ctx } = http;
  if (!(route.name === 'abort' && route.uploadId))
    throw fail('NOT_FOUND', { requestId });

  await options.files.abortUpload(route.uploadId, ctx);
  return json({ aborted: true }, 200, requestId);
}

export const uploadsRouteHandlers: Record<
  string,
  (http: DispatchContext) => Promise<Response>
> = {
  'direct-upload': handleDirectUpload,
  'direct-complete': handleDirectComplete,
  'pdf-merge': handlePdfMerge,
  'pdf-split': handlePdfSplit,
  describe: handleDescribe,
  transform: handleTransform,
  'from-url': handleFromUrl,
  'create-text': handleCreateText,
  'create-upload': handleCreateUpload,
  'get-upload': handleGetUpload,
  'write-part': handleWritePart,
  complete: handleComplete,
  abort: handleAbort,
};
