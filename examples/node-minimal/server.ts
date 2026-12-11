// Feature set: stored. Node HTTP host with SQLite metadata, a Redis queue, and S3 bytes.
import { createFilesHandler, handleNodeRequest } from 'filevora/http';
import { createTestFiles } from 'filevora/testing';
import { createServer } from 'node:http';
import { filesFromEnv } from '../shared/env.ts';
import { exampleHandlerOptions } from '../shared/handler.ts';
import { runHttpExample } from '../shared/serve.ts';

const check = process.argv.includes('--check');
// `--check` uses the zero-infrastructure harness (SQLite, in-process S3, sync processing).
const harness = check ? await createTestFiles() : undefined;
const files = harness?.files ?? filesFromEnv();
const handler = createFilesHandler(exampleHandlerOptions(files));

const server = createServer((req, res) => {
  handleNodeRequest(handler, req, res).catch(() => {
    if (!res.headersSent) res.statusCode = 500;
    res.end();
  });
});

await runHttpExample({
  recipe: 'node-minimal',
  server,
  check,
  close: () => (harness ? harness.close() : files.close()),
});
