import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleNodeRequest } from '../http/index.js';

/**
 * Any fetch-style handler: the one `createFilesHandler` returns, or the MCP
 * endpoint from `createFilesMcpHandler` (`filevora/mcp`).
 */
type FilesHandler = (request: Request) => Promise<Response>;

/**
 * Express middleware for a `createFilesHandler` or `createFilesMcpHandler`
 * handler. Mount it before any body parser on that path: the handler reads
 * the raw request body itself.
 */
export function expressMiddleware(handler: FilesHandler) {
  return (
    req: IncomingMessage,
    res: ServerResponse,
    next?: (error: unknown) => void,
  ) => {
    handleNodeRequest(handler, req, res).catch((error: unknown) => {
      if (next) next(error);
      else if (!res.headersSent) {
        res.statusCode = 500;
        res.end();
      }
    });
  };
}
