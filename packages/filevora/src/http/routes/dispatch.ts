import { fail } from '../../errors/error.js';
import { withFilesBulkAuth } from '../../bulk/authorize.js';
import type { FileOperation, FileRecord } from '../../types/index.js';
import { bulkRouteOperation, type MatchedRoute } from '../route-table.js';
import type { FilesHandlerOptions } from '../handler-options.js';
import type { Principal } from '../../types/index.js';
import type { Telemetry } from '../../telemetry/index.js';
import type { DispatchContext } from '../dispatch-context.js';
import { uploadsRouteHandlers } from './uploads.js';
import { retentionRouteHandlers } from './retention.js';
import { filesRouteHandlers } from './files.js';
import { jobsRouteHandlers } from './jobs.js';
import { bulkRouteHandlers, handleBulkRoute } from './bulk.js';
import { foldersRouteHandlers } from './folders.js';

const ROUTE_HANDLERS: Record<
  string,
  (http: DispatchContext) => Promise<Response>
> = {
  ...uploadsRouteHandlers,
  ...retentionRouteHandlers,
  ...filesRouteHandlers,
  ...jobsRouteHandlers,
  ...bulkRouteHandlers,
  ...foldersRouteHandlers,
};

export async function dispatch(
  options: FilesHandlerOptions,
  request: Request,
  principal: Principal,
  route: MatchedRoute,
  basePath: string,
  origin: string,
  requestId: string,
  tel: Telemetry,
): Promise<Response> {
  const policy = await options.policy({ principal, request });
  const ctx = withFilesBulkAuth(
    {
      principal,
      policy,
      authorize: async (input: {
        principal: Principal;
        operation: FileOperation;
        fileId?: string;
        file?: FileRecord | null;
      }) =>
        options.authorize({
          principal: input.principal,
          operation: input.operation,
          request,
          file:
            input.file ??
            (input.fileId ? ({ id: input.fileId } as FileRecord) : null),
        }),
      ...(options.authorizeMany
        ? { authorizeMany: options.authorizeMany }
        : {}),
    },
    options,
    request,
  );
  const handler =
    ROUTE_HANDLERS[route.name] ??
    (bulkRouteOperation(route.name) ? handleBulkRoute : undefined);
  if (!handler) throw fail('NOT_FOUND', { requestId });
  return handler({
    options,
    request,
    principal,
    route,
    basePath,
    origin,
    requestId,
    tel,
    ctx,
  });
}
