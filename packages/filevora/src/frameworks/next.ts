import { createFilesHandler, type FilesHandlerOptions } from '../http/index.js';
import { createFilesMcpHandler, type McpHandlerOptions } from '../mcp/http.js';
import type { Files, RequestContext } from '../server/index.js';
import { isDeduplicatedCreateUpload } from '../types/index.js';

type NextHandler = (request: Request) => Promise<Response> | Response;

/**
 * App Router handlers. Mount them from `app/api/files/[[...path]]/route.ts`.
 * `HEAD` is the same handler (HLS routes answer HEAD with headers only); Next.js
 * would also derive HEAD from GET when a route file does not export it.
 */
export function createNextHandlers(
  options: FilesHandlerOptions,
): Record<'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', NextHandler> {
  const handle = createFilesHandler(options);
  const route: NextHandler = (request) => handle(request);
  return {
    GET: route,
    HEAD: route,
    POST: route,
    PUT: route,
    PATCH: route,
    DELETE: route,
  };
}

/**
 * @experimental (ADR 0038) App Router handlers for the MCP endpoint. Mount
 * them from `app/api/mcp/route.ts` with `export const runtime = 'nodejs'`
 * (the MCP SDK is Node-oriented). `GET` and `DELETE` answer 405: the endpoint
 * is stateless. Creating them loads the optional MCP SDK
 * peer (`INVALID_CONFIG` with the install hint when it is missing); importing
 * `filevora/next` does not.
 */
export function createNextMcpHandlers(
  options: McpHandlerOptions,
): Record<'GET' | 'POST' | 'DELETE', NextHandler> {
  const handle = createFilesMcpHandler(options);
  const route: NextHandler = (request) => handle(request);
  return { GET: route, POST: route, DELETE: route };
}

/**
 * Body of a server action. The app file adds `'use server'` and passes the
 * signed-in principal. This helper does not render UI.
 */
export async function uploadFormFile(
  files: Files,
  form: FormData,
  ctx: RequestContext,
  options: { describe?: boolean } = {},
) {
  const entry = form.get('file');
  if (!(entry instanceof Blob)) {
    throw new Error('The form field "file" must be a file.');
  }
  const filename = entry instanceof File ? entry.name : 'upload.bin';
  const bytes = new Uint8Array(await entry.arrayBuffer());
  const created = await files.createUpload(
    {
      filename,
      mimeType: entry.type || 'application/octet-stream',
      bytes: bytes.byteLength,
      ...(options.describe !== undefined ? { describe: options.describe } : {}),
      ...(form.get('describe') === 'true'
        ? { describe: true }
        : form.get('describe') === 'false'
          ? { describe: false }
          : {}),
    },
    ctx,
  );
  if (isDeduplicatedCreateUpload(created)) return created.file;
  const session = created;
  for (let part = 1; part <= session.partCount; part += 1) {
    const start = (part - 1) * session.partSize;
    const end = Math.min(start + session.partSize, bytes.byteLength);
    await files.writePart(session.id, part, bytes.subarray(start, end), ctx);
  }
  return files.completeUpload(session.id, {}, ctx);
}
