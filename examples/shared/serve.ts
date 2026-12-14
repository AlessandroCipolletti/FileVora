import { createServer, type Server } from 'node:http';
import { handleNodeRequest } from 'filevora/http';
import { smokeUpload, SMOKE_IDENTITY } from './smoke.ts';

export type WebHandler = (request: Request) => Promise<Response>;

/** Node server that forwards every request to a Web `Request` handler. */
export function createWebServer(handle: WebHandler): Server {
  return createServer((req, res) => {
    handleNodeRequest(handle, req, res).catch(() => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
  });
}

export function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('The server did not bind a TCP port.'));
        return;
      }
      resolve(address.port);
    });
  });
}

export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

export interface HttpExampleOptions {
  /** Recipe id printed in the JSON success line. */
  recipe: string;
  server: Server;
  /** `--check`: run the upload smoke test on an ephemeral port, then exit. */
  check: boolean;
  /** Releases Filevora (and any test harness) when the example stops. */
  close: () => Promise<void>;
  /** Extra `--check` step run against the bound origin after the upload smoke test. */
  extraCheck?: (origin: string) => Promise<void>;
}

/**
 * `--check` binds an ephemeral port, uploads a PNG over HTTP, reads it back
 * through its signed URL, prints `{"ok":true,"recipe":...}`, and exits.
 * Without `--check` the server listens on `PORT` (default: ephemeral), prints
 * `listening <port>`, and closes cleanly on SIGTERM.
 */
export async function runHttpExample(
  options: HttpExampleOptions,
): Promise<void> {
  if (options.check) {
    const port = await listen(options.server, 0);
    try {
      await smokeUpload(`http://127.0.0.1:${port}`, SMOKE_IDENTITY);
      await options.extraCheck?.(`http://127.0.0.1:${port}`);
    } finally {
      await closeServer(options.server).catch(() => undefined);
      await options.close();
    }
    process.stdout.write(
      `${JSON.stringify({ ok: true, recipe: options.recipe })}\n`,
    );
    return;
  }
  const port = await listen(options.server, Number(process.env.PORT ?? 0));
  process.stdout.write(`listening ${port}\n`);
  process.once('SIGTERM', () => {
    void closeServer(options.server)
      .catch(() => undefined)
      .then(() => options.close())
      .finally(() => process.exit(0));
  });
}
