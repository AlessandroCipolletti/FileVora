// Feature set: stored. Express 5 app that mounts the Filevora middleware.
import express from 'express';
import { expressMiddleware } from 'filevora/express';
import { createFilesHandler } from 'filevora/http';
import { createTestFiles } from 'filevora/testing';
import { createServer } from 'node:http';
import { filesFromEnv } from '../shared/env.ts';
import {
  exampleHandlerOptions,
  FILEVORA_BASE_PATH,
} from '../shared/handler.ts';
import { runHttpExample } from '../shared/serve.ts';

const check = process.argv.includes('--check');
const harness = check ? await createTestFiles() : undefined;
const files = harness?.files ?? filesFromEnv();
const handler = createFilesHandler(exampleHandlerOptions(files));

const app = express();
// Match the full path. `app.use('/api/files', ...)` would strip the prefix that the handler routes on.
app.all(
  new RegExp(`^${FILEVORA_BASE_PATH}(/.*)?$`),
  expressMiddleware(handler),
);

await runHttpExample({
  recipe: 'express-minimal',
  server: createServer(app),
  check,
  close: () => (harness ? harness.close() : files.close()),
});
