// Feature set: stored. A Nest-style controller around the Filevora handler.
//
// This file does not install the Nest runtime, so the repo stays small. In a
// Nest app, `files()` below is the method of a `@Controller()` class decorated
// with `@All('api/files/*path')`. Nest passes the Web `Request`, and the method
// returns the Web `Response` that the handler produced.
import { createFilesHandler, handleNodeRequest } from 'filevora/http';
import { createTestFiles } from 'filevora/testing';
import { createServer } from 'node:http';
import { filesFromEnv } from '../shared/env.ts';
import { exampleHandlerOptions } from '../shared/handler.ts';
import { runHttpExample } from '../shared/serve.ts';

type Handle = (request: Request) => Promise<Response>;

class FilesController {
  private readonly handle: Handle;

  constructor(handle: Handle) {
    this.handle = handle;
  }

  files(request: Request): Promise<Response> {
    return this.handle(request);
  }
}

const check = process.argv.includes('--check');
const harness = check ? await createTestFiles() : undefined;
const files = harness?.files ?? filesFromEnv();
const controller = new FilesController(
  createFilesHandler(exampleHandlerOptions(files)),
);

const server = createServer((req, res) => {
  handleNodeRequest((request) => controller.files(request), req, res).catch(
    () => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    },
  );
});

await runHttpExample({
  recipe: 'nestjs-minimal',
  server,
  check,
  close: () => (harness ? harness.close() : files.close()),
});
