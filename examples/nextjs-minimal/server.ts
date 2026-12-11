// Feature set: stored. Serves the App Router route module with Node's http server.
// Next.js is not installed here. The route module is the same file a Next app uses.
import { createTestFiles } from 'filevora/testing';
import { setFiles } from './lib/files.ts';
import * as route from './app/api/files/[[...path]]/route.ts';
import { createWebServer, runHttpExample } from '../shared/serve.ts';

const check = process.argv.includes('--check');
const harness = check ? await createTestFiles() : undefined;
if (harness) setFiles(harness.files);

type Handle = (request: Request) => Promise<Response>;
const methods: Record<string, Handle> = {
  GET: route.GET,
  POST: route.POST,
  PUT: route.PUT,
  PATCH: route.PATCH,
  DELETE: route.DELETE,
};

await runHttpExample({
  recipe: 'nextjs-minimal',
  server: createWebServer((request) =>
    (methods[request.method] ?? route.GET)(request),
  ),
  check,
  close: async () => {
    if (harness) await harness.close();
  },
});
