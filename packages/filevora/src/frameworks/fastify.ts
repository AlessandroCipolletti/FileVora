import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleNodeRequest } from '../http/index.js';

/**
 * Any fetch-style handler: the one `createFilesHandler` returns, or the MCP
 * endpoint from `createFilesMcpHandler` (`filevora/mcp`).
 */
type FilesHandler = (request: Request) => Promise<Response>;

interface FastifyLike {
  all(
    path: string,
    handler: (
      request: { raw: IncomingMessage },
      reply: { raw: ServerResponse; hijack: () => void },
    ) => Promise<void>,
  ): void;
  removeAllContentTypeParsers?: () => void;
  addContentTypeParser?: (
    contentType: string,
    parser: (
      request: unknown,
      payload: unknown,
      done: (error: Error | null, body?: unknown) => void,
    ) => void,
  ) => void;
}

/**
 * Fastify plugin. Call `reply.hijack()` so Fastify does not write a second body.
 * Inside the plugin's (encapsulated) context Fastify's body parsers are
 * replaced by a catch-all that leaves the request stream unread, so the
 * handler gets the raw body (JSON included). Register it with
 * `app.register(...)`, not wrapped in `fastify-plugin`, so the parsers of the
 * rest of the app stay as they are.
 */
export function fastifyPlugin(handler: FilesHandler) {
  return async function filevoraPlugin(app: FastifyLike) {
    if (
      typeof app.removeAllContentTypeParsers === 'function' &&
      typeof app.addContentTypeParser === 'function'
    ) {
      app.removeAllContentTypeParsers();
      app.addContentTypeParser('*', (_request, _payload, done) => done(null));
    }
    // `/*` does not match the bare prefix (`register(..., { prefix: '/mcp' })`
    // routes `/mcp/*` only), and MCP clients POST to exactly `/mcp`: `/`
    // covers it.
    app.all('/', route);
    app.all('/*', route);

    async function route(
      request: { raw: IncomingMessage },
      reply: { raw: ServerResponse; hijack: () => void },
    ): Promise<void> {
      reply.hijack();
      try {
        await handleNodeRequest(handler, request.raw, reply.raw);
      } catch (error) {
        // A hijacked reply is never answered by Fastify: end it here, then let
        // Fastify log the error.
        if (!reply.raw.headersSent) {
          reply.raw.statusCode = 500;
          reply.raw.end();
        }
        throw error;
      }
    }
  };
}
