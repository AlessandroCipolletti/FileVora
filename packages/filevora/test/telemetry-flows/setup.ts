import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FilesOptions } from '../../dist/config/schema.js';
import { createFilesHandler } from '../../dist/http/index.js';
import type { Files } from '../../dist/server/index.js';
import { samplePng } from '../../dist/testing/index.js';
import { startLocalStack } from '../local-stack.ts';
import { createMockGemini } from '../search-helpers.ts';

/**
 * Step 05b flow driver (ADR 0037, prompt tests 1, 2, 8, 9, 12). Exercises
 * every Filevora flow through the HTTP handler (SDK where no route exists)
 * with seeded secrets, and returns every token, URL, object key, and id the
 * flows saw. It never imports `@opentelemetry/*`: the API-absent child
 * process runs it with OTel resolution blocked.
 */

/** Distinctive values that must never reach telemetry. */
export const SECRETS = {
  signingSecret: 'S3CRET-signing-7f3a9c1e',
  webhookSecret: 'S3CRET-whsec-2b8d61',
  s3Secret: 'S3CRET-s3key-91fe0d',
  bucket: 'fv-s3cret-bucket-4d2',
  /** Part of the temp directory, so of the SQLite database URL. */
  dbPathSecret: 'S3CRETdbpath5e1',
  geminiKey: 'S3CRET-gemini-key-0c77',
  fileName: 'secret-invoice-name-8812.png',
  directName: 'secret-direct-name-b40.png',
  textName: 'secret-notes-31c.txt',
  textBody: 'S3CRET text body 6a1f: quarterly salaries',
  downloadName: 'secret-download-name-6b2.pdf',
  attrKey: 'secretattrkey77',
  attrValue: 'S3CRET-attr-value-a9',
  tagValue: 'secrettag5512',
  descriptionText: 'S3CRET description 7d0e of a private scene',
  importPathSecret: 'import-S3CRET-path-e41',
  importQuerySecret: 'qS3CRET1b9',
  webhookPathSecret: 'hook-S3CRET-path-c08',
  replayPathSecret: 'replay-S3CRET-path-55',
  idempotencyKey: 'idem-S3CRET-3f0',
  clientIp: '203.0.113.77',
  ownerId: 'owner-S3CRET-7a1',
  tenantId: 'tenant-SECRET-abc',
  searchQuery: 'S3CRET semantic query 0x42',
  /** A request-supplied preset name that is not configured (passes the name rule). */
  presetName: 'secret-preset-q3-plan',
  /** Upload content the stub scanner reports as infected. */
  infectedMarker: 'EICAR-S3CRET-infected-71',
  /** Upload content that makes the stub scanner throw. */
  scanErrorMarker: 'S3CRET-scan-error-0b',
  /** Text of the stub scanner's thrown error. */
  scannerMessage: 'S3CRET-scanner-host-e2',
} as const;

/** Code on the quarantined file when the scanner rejects the original. */
const SCAN_CODE = {
  'scan.infected': 'MALWARE_DETECTED',
  'scan.error': 'MALWARE_SCAN_FAILED',
} as const;

const BASE = '/api/files';
const ORIGIN = 'http://app.test';

export const hasFfmpeg =
  spawnSync('ffmpeg', ['-version']).status === 0 &&
  spawnSync('ffprobe', ['-version']).status === 0;

/**
 * A POSIX shell runs the `pdftoppm` stub, so the Poppler step runs on every
 * runner (installed or not) and gives the same result in every run.
 */
export const hasBinaryStubs = process.platform !== 'win32';

/**
 * A shell script with the `pdftoppm` CLI contract Filevora uses: a PNG at
 * `{out}.png` (`-singlefile`) or `{prefix}-{page}.png`. Returns the directory
 * to put first on PATH.
 */
function installBinaryStubs(dir: string): string {
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  const png = path.join(bin, 'sample.png');
  writeFileSync(png, samplePng());
  const file = path.join(bin, 'pdftoppm');
  writeFileSync(
    file,
    [
      '#!/bin/sh',
      'single=0; first=1',
      'while [ $# -gt 2 ]; do',
      '  case "$1" in -singlefile) single=1 ;; -f) shift; first=$1 ;; esac',
      '  shift',
      'done',
      `if [ $single = 1 ]; then cp '${png}' "$2.png"; else cp '${png}' "$2-$first.png"; fi`,
      '',
    ].join('\n'),
  );
  chmodSync(file, 0o755);
  return bin;
}

/**
 * Infected when the bytes carry `infectedMarker`; throws a message with a
 * secret when they carry `scanErrorMarker`; clean otherwise.
 */
const stubScanner = {
  async scan(input: { bytes?: Uint8Array }): Promise<'clean' | 'infected'> {
    const text = input.bytes ? Buffer.from(input.bytes).toString('latin1') : '';
    if (text.includes(SECRETS.infectedMarker)) return 'infected';
    if (text.includes(SECRETS.scanErrorMarker)) {
      throw new Error(`scanner unreachable at ${SECRETS.scannerMessage}`);
    }
    return 'clean';
  },
};

/** A local server: the URL-import source, the webhook receiver, and the fake Gemini. */
interface Peers {
  url: string;
  /** Request paths the receiver got (webhooks and replays). */
  received: string[];
  close(): Promise<void>;
}

function bodyOf(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

async function startPeers(): Promise<Peers> {
  const png = Buffer.from(samplePng());
  const received: string[] = [];
  const server: Server = createServer((req, res) => {
    void bodyOf(req).then(() => {
      const url = req.url ?? '/';
      if (
        req.method === 'GET' &&
        url.startsWith(`/${SECRETS.importPathSecret}/`)
      ) {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(png);
        return;
      }
      if (req.method === 'POST') {
        received.push(url);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    received,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Gemini fake: a fixed secret description and tag; embeddings from the search mock. */
function fakeGemini(): typeof fetch {
  const embeddings = createMockGemini();
  return async (input, init) => {
    const url = String(input);
    if (url.includes(':generateContent')) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      description_long: SECRETS.descriptionText,
                      description_short: SECRETS.descriptionText,
                      tags: [{ category: 'subject', tag: SECRETS.tagValue }],
                    }),
                  },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 34 },
        }),
        { status: 200 },
      );
    }
    if (url.includes(':embedContent')) return embeddings.fetchImpl(input, init);
    if (init?.method === 'DELETE') return new Response(null, { status: 200 });
    return new Response(
      JSON.stringify({
        file: { name: 'files/abc', uri: 'https://gemini.example/abc' },
      }),
      { status: 200 },
    );
  };
}

export interface FlowStack {
  files: Files;
  handler: (request: Request) => Promise<Response>;
  /** Host policy `tenantQuotaBytes` for later requests (`undefined`: none). */
  setQuota(bytes: number | undefined): void;
  dir: string;
  emulatorUrl: string;
  peers: Peers;
  close(): Promise<void>;
}

/**
 * SQLite in a temp dir whose name carries a secret, the S3 emulator with a
 * secret key and bucket, Redis from `REDIS_URL`, sync processing, the fake
 * Gemini, and a webhook target with a secret.
 */
export async function startFlowStack(
  telemetry: FilesOptions['telemetry'] = {},
): Promise<FlowStack> {
  const dir = mkdtempSync(
    path.join(tmpdir(), `filevora-otel-${SECRETS.dbPathSecret}-`),
  );
  const savedPath = process.env.PATH;
  if (hasBinaryStubs) {
    const bin = installBinaryStubs(dir);
    process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ''}`;
  }
  const restorePath = () => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  };
  const peers = await startPeers().catch((error: unknown) => {
    restorePath();
    rmSync(dir, { recursive: true, force: true });
    throw error;
  });
  const stack = await startLocalStack(dir, {
    safety: { scanner: stubScanner },
    signingSecrets: [SECRETS.signingSecret],
    storage: {
      s3: { bucket: SECRETS.bucket, secretAccessKey: SECRETS.s3Secret },
    },
    defaults: { allowPublicFiles: true },
    delivery: { accessLoggingEnabled: true },
    remote: {
      allowPrivate: true,
      allowedPorts: [Number(new URL(peers.url).port)],
    },
    webhooks: {
      allowLoopback: true,
      url: `${peers.url}/${SECRETS.webhookPathSecret}?k=${SECRETS.webhookSecret}`,
      secret: SECRETS.webhookSecret,
    },
    descriptions: {
      enabled: true,
      apiKey: SECRETS.geminiKey,
      fetchImpl: fakeGemini(),
      retryDelayMs: 0,
    },
    hls: { defaultRenditions: [144], segmentSeconds: 2 },
    telemetry,
  }).catch(async (error: unknown) => {
    await peers.close();
    restorePath();
    rmSync(dir, { recursive: true, force: true });
    throw error;
  });
  const principal = { id: SECRETS.ownerId, tenantId: SECRETS.tenantId };
  let quota: number | undefined;
  const handler = createFilesHandler({
    files: stack.files,
    authenticate: async () => principal,
    authorize: async () => true,
    policy: async () =>
      quota === undefined ? {} : { tenantQuotaBytes: quota },
    basePath: BASE,
    allowRetentionCleanup: true,
  });
  return {
    files: stack.files,
    handler,
    setQuota(bytes) {
      quota = bytes;
    },
    dir,
    emulatorUrl: stack.emulatorUrl,
    peers,
    async close() {
      try {
        await stack.files.close();
        await stack.closeEmulator();
        await peers.close();
      } finally {
        restorePath();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

export { BASE, ORIGIN, SCAN_CODE };
