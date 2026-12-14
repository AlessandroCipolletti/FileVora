import type { McpDataToolHandler } from '../types.js';
import { stringArg, text } from './shared.js';

/**
 * `data` write tools (scope `write`, ADR 0038). Same identity rules as the
 * read tools. Text output as in 1.5.0; step 04a adds structured output and
 * the other write tools.
 */
export const writeHandlers: Record<string, McpDataToolHandler> = {
  retry_job: async (args, { files, request }) =>
    text(
      JSON.stringify(await files.retryJob(stringArg(args, 'jobId')!, request)),
    ),
  describe_file: async (args, { files, request }) => {
    const record = await files.describeFile(
      stringArg(args, 'fileId')!,
      request,
    );
    // Never the whole record (metadata, text body): only the description.
    return text(
      JSON.stringify({
        fileId: record.id,
        description: record.description ?? null,
      }),
    );
  },
};
