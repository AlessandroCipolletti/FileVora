import type { DispatchContext } from '../dispatch-context.js';
import { bulkRouteOperation } from '../route-table.js';
import { fail } from '../../errors/error.js';
import {
  asRecord,
  bulkHttpStatus,
  parseArchiveInput,
  parseBulkInput,
  readJson,
} from '../read-request.js';
import { json } from '../send-content.js';

export async function handleBulkRoute(
  http: DispatchContext,
): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  const bulkOperation = bulkRouteOperation(route.name);
  if (!bulkOperation) throw fail('NOT_FOUND', { requestId });

  const record = asRecord(await readJson(request));
  const input = parseBulkInput(record, bulkOperation, requestId);
  const result = await options.files.bulk(input, ctx);
  return json(result, bulkHttpStatus(result), requestId);
}

async function handleGetBulk(http: DispatchContext): Promise<Response> {
  const { options, route, requestId, ctx } = http;
  if (!(route.name === 'get-bulk' && route.bulkId))
    throw fail('NOT_FOUND', { requestId });

  return json(await options.files.getBulk(route.bulkId, ctx), 200, requestId);
}

async function handleCreateArchive(http: DispatchContext): Promise<Response> {
  const { options, request, route, basePath, origin, requestId, ctx } = http;
  if (!(route.name === 'create-archive'))
    throw fail('NOT_FOUND', { requestId });

  const record = asRecord(await readJson(request));
  const grant = await options.files.createArchive(
    {
      ...parseArchiveInput(record),
      baseUrl: `${origin}${basePath}`,
    },
    ctx,
  );
  return json(grant, 201, requestId);
}

async function handleGetArchive(http: DispatchContext): Promise<Response> {
  const { options, route, requestId, ctx } = http;
  if (!(route.name === 'get-archive' && route.archiveId))
    throw fail('NOT_FOUND', { requestId });

  return json(
    await options.files.getArchive(route.archiveId, ctx),
    200,
    requestId,
  );
}

async function handleCancelArchive(http: DispatchContext): Promise<Response> {
  const { options, route, requestId, ctx } = http;
  if (!(route.name === 'cancel-archive' && route.archiveId))
    throw fail('NOT_FOUND', { requestId });

  return json(
    await options.files.cancelArchive(route.archiveId, ctx),
    200,
    requestId,
  );
}

export const bulkRouteHandlers: Record<
  string,
  (http: DispatchContext) => Promise<Response>
> = {
  'get-bulk': handleGetBulk,
  'create-archive': handleCreateArchive,
  'get-archive': handleGetArchive,
  'cancel-archive': handleCancelArchive,
};
