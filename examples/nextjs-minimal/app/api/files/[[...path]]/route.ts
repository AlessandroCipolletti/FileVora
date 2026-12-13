// Next.js App Router catch-all route. The imports are relative to this example.
// In a Next app, keep the same exports and point the imports at your own modules.
import { createNextHandlers } from 'filevora/next';
import { exampleHandlerOptions } from '../../../../../shared/handler.ts';
import { getFiles } from '../../../../lib/files.ts';

type Handlers = ReturnType<typeof createNextHandlers>;

let handlers: Handlers | undefined;

function routes(): Handlers {
  handlers ??= createNextHandlers(exampleHandlerOptions(getFiles()));
  return handlers;
}

export const GET = async (request: Request): Promise<Response> =>
  routes().GET(request);
export const HEAD = async (request: Request): Promise<Response> =>
  routes().HEAD(request);
export const POST = async (request: Request): Promise<Response> =>
  routes().POST(request);
export const PUT = async (request: Request): Promise<Response> =>
  routes().PUT(request);
export const PATCH = async (request: Request): Promise<Response> =>
  routes().PATCH(request);
export const DELETE = async (request: Request): Promise<Response> =>
  routes().DELETE(request);
