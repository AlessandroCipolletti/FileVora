import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';

interface Part {
  etag: string;
  body: Buffer;
}

interface Upload {
  parts: Map<number, Part>;
}

/**
 * Path-style S3 subset for tests. It stores parts and does not require Docker.
 * It rejects a request whose URL contains the raw secret. It does not validate SigV4.
 */
export async function startS3Emulator(options: {
  bucket: string;
  secret: string;
  /**
   * @internal Test hook: keys for which DeleteObjects and DELETE report
   * `AccessDenied` and keep the object.
   */
  failDeleteKeys?: (key: string) => boolean;
}): Promise<{
  url: string;
  /** Request counts per delete operation, so tests can assert batching. */
  stats: { deleteObjects: number; deleteObject: number };
  close: () => Promise<void>;
}> {
  const objects = new Map<string, Buffer>();
  /** Content-Type sent with each PUT, echoed on GET and HEAD. */
  const types = new Map<string, string>();
  const uploads = new Map<string, Upload>();
  const stats = { deleteObjects: 0, deleteObject: 0 };
  const refuses = options.failDeleteKeys ?? (() => false);
  const server = createServer(async (req, res) => {
    try {
      const host = req.headers.host ?? '127.0.0.1';
      const url = new URL(req.url ?? '/', `http://${host}`);
      if (
        url.search.includes(options.secret) ||
        (req.url ?? '').includes(options.secret)
      ) {
        res.writeHead(403);
        res.end('secret leaked');
        return;
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, cors());
        res.end();
        return;
      }
      if (
        req.method === 'POST' &&
        url.searchParams.has('delete') &&
        /^\/[^/]+\/?$/.test(url.pathname)
      ) {
        // Like the single-object handlers, tolerate another bucket name: those
        // keys are stored with the `/{bucket}/` path in front.
        const bucketPath = url.pathname.replace(/\/$/, '');
        const storedPrefix =
          bucketPath === `/${options.bucket}` ? '' : `${bucketPath}/`;
        if (!req.headers.authorization) {
          res.writeHead(403, cors());
          res.end('unsigned');
          return;
        }
        stats.deleteObjects += 1;
        const xml = (await readBody(req)).toString('utf8');
        const quiet = /<Quiet>\s*true\s*<\/Quiet>/i.test(xml);
        const keys = [...xml.matchAll(/<Object>([\s\S]*?)<\/Object>/g)]
          .map((match) => /<Key>([\s\S]*?)<\/Key>/.exec(match[1] ?? '')?.[1])
          .filter((value): value is string => value !== undefined)
          .map(unescapeXml);
        let entries = '';
        for (const name of keys) {
          if (refuses(name)) {
            entries += `<Error><Key>${escapeXml(name)}</Key><Code>AccessDenied</Code><Message>denied</Message></Error>`;
            continue;
          }
          objects.delete(`${storedPrefix}${name}`);
          if (!quiet)
            entries += `<Deleted><Key>${escapeXml(name)}</Key></Deleted>`;
        }
        res.writeHead(200, { 'content-type': 'application/xml', ...cors() });
        res.end(
          `<?xml version="1.0" encoding="UTF-8"?><DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${entries}</DeleteResult>`,
        );
        return;
      }
      const key = decodeURIComponent(
        url.pathname.replace(new RegExp(`^/${options.bucket}/`), ''),
      );
      if (req.method === 'POST' && url.searchParams.has('uploads')) {
        const uploadId = randomBytes(8).toString('hex');
        uploads.set(uploadId, { parts: new Map() });
        res.writeHead(200, { 'content-type': 'application/xml', ...cors() });
        res.end(
          `<InitiateMultipartUploadResult><Bucket>${options.bucket}</Bucket><Key>${key}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
        );
        return;
      }
      const uploadId = url.searchParams.get('uploadId');
      if (req.method === 'PUT' && !uploadId) {
        const body = await readBody(req);
        objects.set(key, body);
        const type = req.headers['content-type'];
        if (typeof type === 'string' && type) types.set(key, type);
        else types.delete(key);
        res.writeHead(200, {
          etag: `"${createHash('md5').update(body).digest('hex')}"`,
          ...cors(),
        });
        res.end();
        return;
      }
      if (
        req.method === 'PUT' &&
        uploadId &&
        url.searchParams.get('partNumber')
      ) {
        const body = await readBody(req);
        const etag = `"${createHash('md5').update(body).digest('hex')}"`;
        const upload = uploads.get(uploadId);
        if (!upload) {
          res.writeHead(404);
          res.end();
          return;
        }
        upload.parts.set(Number(url.searchParams.get('partNumber')), {
          etag,
          body,
        });
        res.writeHead(200, { etag, ...cors() });
        res.end();
        return;
      }
      if (req.method === 'POST' && uploadId) {
        const upload = uploads.get(uploadId);
        const xml = (await readBody(req)).toString();
        if (!upload) {
          res.writeHead(404);
          res.end();
          return;
        }
        const numbers = [
          ...xml.matchAll(/<PartNumber>(\d+)<\/PartNumber>/g),
        ].map((match) => Number(match[1]));
        const chunks = numbers
          .sort((a, b) => a - b)
          .map((number) => upload.parts.get(number)?.body);
        if (chunks.some((chunk) => !chunk)) {
          res.writeHead(400);
          res.end('missing part');
          return;
        }
        objects.set(key, Buffer.concat(chunks as Buffer[]));
        uploads.delete(uploadId);
        res.writeHead(200, { 'content-type': 'application/xml', ...cors() });
        res.end(
          `<CompleteMultipartUploadResult><Bucket>${options.bucket}</Bucket><Key>${key}</Key><ETag>"done"</ETag></CompleteMultipartUploadResult>`,
        );
        return;
      }
      if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
        const prefix = url.searchParams.get('prefix') ?? '';
        const contents = [...objects.entries()]
          .filter(([name]) => name.startsWith(prefix))
          .map(
            ([name, body]) =>
              `<Contents><Key>${escapeXml(name)}</Key><Size>${body.byteLength}</Size></Contents>`,
          )
          .join('');
        res.writeHead(200, { 'content-type': 'application/xml', ...cors() });
        res.end(
          `<ListBucketResult><Name>${options.bucket}</Name>${contents}</ListBucketResult>`,
        );
        return;
      }
      if (req.method === 'GET') {
        const headerAuth = Boolean(req.headers.authorization);
        const querySigned = [...url.searchParams.keys()].some(
          (key) => key.toLowerCase() === 'x-amz-signature',
        );
        if (!headerAuth && !querySigned) {
          res.writeHead(403, cors());
          res.end('unsigned');
          return;
        }
        const object = objects.get(key);
        if (!object) {
          res.writeHead(404);
          res.end();
          return;
        }
        // Presigned GETs may override the type (`response-content-type`).
        const contentType =
          url.searchParams.get('response-content-type') ??
          types.get(key) ??
          'application/octet-stream';
        const range = /^bytes=(\d+)-(\d*)$/.exec(
          String(req.headers.range ?? '').trim(),
        );
        if (range?.[1] !== undefined) {
          const start = Number(range[1]);
          const end = Math.min(
            range[2] ? Number(range[2]) : object.byteLength - 1,
            object.byteLength - 1,
          );
          if (start >= object.byteLength || end < start) {
            res.writeHead(416, {
              'content-range': `bytes */${object.byteLength}`,
              ...cors(),
            });
            res.end();
            return;
          }
          const slice = object.subarray(start, end + 1);
          res.writeHead(206, {
            'content-length': slice.byteLength,
            'content-range': `bytes ${start}-${end}/${object.byteLength}`,
            'content-type': contentType,
            ...cors(),
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, {
          'content-length': object.byteLength,
          'content-type': contentType,
          ...cors(),
        });
        res.end(object);
        return;
      }
      if (req.method === 'HEAD') {
        const object = objects.get(key);
        if (!object) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          'content-length': object.byteLength,
          ...(types.has(key) ? { 'content-type': types.get(key) } : {}),
          ...cors(),
        });
        res.end();
        return;
      }
      if (req.method === 'DELETE') {
        stats.deleteObject += 1;
        if (refuses(key)) {
          res.writeHead(403, { 'content-type': 'application/xml', ...cors() });
          res.end(
            `<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>denied</Message></Error>`,
          );
          return;
        }
        objects.delete(key);
        res.writeHead(204, cors());
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    } catch {
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    stats,
    close: () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

function cors(): Record<string, string> {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,PUT,POST,DELETE,HEAD,OPTIONS',
    'access-control-allow-headers': '*',
    'access-control-expose-headers': 'ETag',
  };
}

const XML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
};

function unescapeXml(value: string): string {
  return value.replace(
    /&(?:amp|lt|gt|quot|apos);/g,
    (entity) => XML_ENTITIES[entity] ?? entity,
  );
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
