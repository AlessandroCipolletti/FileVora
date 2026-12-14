import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fail } from '../errors/error.js';

/**
 * Adapt a Node HTTP request to the Web handler returned by `createFilesHandler`.
 * The body is streamed. No filesystem path from the URL is read directly.
 */
export async function handleNodeRequest(
  handler: (request: Request) => Promise<Response>,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const host = req.headers.host ?? '127.0.0.1';
  const url = new URL(req.url ?? '/', `http://${host}`);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers.set(key, value);
    else if (Array.isArray(value)) headers.set(key, value.join(', '));
  }
  const method = req.method ?? 'GET';
  const init: RequestInit & { duplex?: 'half' } = { method, headers };
  if (method !== 'GET' && method !== 'HEAD') {
    // A body parser mounted earlier (express.json(), a Fastify content-type
    // parser) already consumed the stream: the handler would see an empty or
    // partial body. Fail with the fix instead of a misleading 400.
    if (req.readableDidRead)
      throw fail('INVALID_CONFIG', {
        message:
          'The request body was already read before Filevora got it. Mount the Filevora handler before any body parser (express.json(), express.urlencoded(), a Fastify content-type parser) on its path.',
      });
    init.body = Readable.toWeb(req) as ReadableStream;
    init.duplex = 'half';
  }
  const response = await handler(new Request(url, init));
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  if (!response.body) {
    res.end();
    return;
  }
  await pipeline(
    Readable.fromWeb(response.body as import('node:stream/web').ReadableStream),
    res,
  );
}
