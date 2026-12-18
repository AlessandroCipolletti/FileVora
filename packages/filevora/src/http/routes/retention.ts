import type { DispatchContext } from '../dispatch-context.js';
import { fail } from '../../errors/error.js';
import { asRecord, readJson } from '../read-request.js';
import { json } from '../send-content.js';

async function handleCleanup(http: DispatchContext): Promise<Response> {
  const { options, request, route, requestId, ctx } = http;
  if (!(route.name === 'cleanup')) throw fail('NOT_FOUND', { requestId });

  if (options.allowRetentionCleanup !== true) {
    throw fail('FORBIDDEN', {
      message:
        'POST /retention/cleanup is disabled. Pass allowRetentionCleanup: true to createFilesHandler to enable it.',
      requestId,
    });
  }
  const body = asRecord(await readJson(request));
  return json(
    await options.files.retentionSweep({ dryRun: body.dryRun === true }, ctx),
    200,
    requestId,
  );
}

export const retentionRouteHandlers: Record<
  string,
  (http: DispatchContext) => Promise<Response>
> = {
  cleanup: handleCleanup,
};
