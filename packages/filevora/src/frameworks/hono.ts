/**
 * Any fetch-style handler: the one `createFilesHandler` returns, or the MCP
 * endpoint from `createFilesMcpHandler` (`filevora/mcp`).
 */
type FilesHandler = (request: Request) => Promise<Response>;

interface HonoContext {
  req: { raw: Request };
}

/** Hono handler. `app.all('/*', honoHandler(handler))`. */
export function honoHandler(handler: FilesHandler) {
  return (context: HonoContext) => handler(context.req.raw);
}
