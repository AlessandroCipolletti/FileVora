import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createFiles } from 'filevora/server';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const principal = { id: 'user-pack', tenantId: 'tenant-pack' };
const secret = 'signing-key-current-a';

function fail(message) {
  globalThis.console.error(message);
  process.exit(1);
}

const bin = path.join(process.cwd(), 'node_modules', '.bin', 'filevora');
const version = spawnSync(bin, ['--version'], { encoding: 'utf8' });
if (version.status !== 0 || !/\d+\.\d+\.\d+/.test(version.stdout)) {
  fail(version.stderr || 'filevora --version failed');
}
if (version.stderr.includes('ExperimentalWarning')) {
  fail(version.stderr);
}

const pkgRoot = path.join(process.cwd(), 'node_modules', 'filevora');
for (const rel of [
  'capabilities.json',
  'filevora.integration.json',
  'llms.txt',
  'schemas/capabilities.schema.json',
  'schemas/config.schema.json',
  'schemas/cli-output.schema.json',
  'schemas/diagnostics.schema.json',
  'schemas/integration.schema.json',
  'schemas/openapi.json',
]) {
  if (!existsSync(path.join(pkgRoot, rel))) {
    fail(`Packed filevora tarball is missing ${rel}`);
  }
}
// The shipped llms.txt (served as the filevora://docs/llms.txt MCP resource)
// must be the repository's, byte for byte.
if (process.env.GITHUB_WORKSPACE) {
  const shipped = readFileSync(path.join(pkgRoot, 'llms.txt'), 'utf8');
  const source = readFileSync(
    path.join(process.env.GITHUB_WORKSPACE, 'llms.txt'),
    'utf8',
  );
  if (shipped !== source)
    fail('Packed llms.txt differs from the repository llms.txt');
}

const root = mkdtempSync(path.join(tmpdir(), 'filevora-pack-'));
try {
  const workerEnv = {
    ...process.env,
    FILEVORA_DATABASE_URL: `sqlite://${path.join(root, 'worker.sqlite')}`,
    FILEVORA_S3_ENDPOINT:
      process.env.FILEVORA_S3_ENDPOINT || 'http://127.0.0.1:9000',
    FILEVORA_S3_BUCKET: process.env.FILEVORA_S3_BUCKET || 'filevora-pack',
    FILEVORA_S3_REGION: process.env.FILEVORA_S3_REGION || 'us-east-1',
    FILEVORA_S3_ACCESS_KEY_ID: process.env.FILEVORA_S3_ACCESS_KEY_ID || 'local',
    FILEVORA_S3_SECRET_ACCESS_KEY:
      process.env.FILEVORA_S3_SECRET_ACCESS_KEY || 'localpassword',
  };
  delete workerEnv.REDIS_URL;
  delete workerEnv.FILEVORA_CONFIG_PATH;
  const worker = spawnSync(bin, ['worker'], {
    encoding: 'utf8',
    env: workerEnv,
  });
  if (
    worker.status === 0 ||
    !`${worker.stdout}${worker.stderr}`.includes('REDIS_URL')
  ) {
    fail(
      `filevora worker should fail without Redis\n${worker.stdout}${worker.stderr}`,
    );
  }

  if (process.env.FILEVORA_S3_ENDPOINT) {
    const { CreateBucketCommand, S3Client } =
      await import('@aws-sdk/client-s3');
    const bucket = process.env.FILEVORA_S3_BUCKET || 'filevora-pack';
    const client = new S3Client({
      region: process.env.FILEVORA_S3_REGION || 'us-east-1',
      endpoint: process.env.FILEVORA_S3_ENDPOINT,
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.FILEVORA_S3_ACCESS_KEY_ID || 'local',
        secretAccessKey:
          process.env.FILEVORA_S3_SECRET_ACCESS_KEY || 'localpassword',
      },
    });
    await client
      .send(new CreateBucketCommand({ Bucket: bucket }))
      .catch(() => undefined);
    client.destroy();
    const remote = createFiles({
      env: 'test',
      storage: {
        s3: {
          endpoint: process.env.FILEVORA_S3_ENDPOINT,
          region: process.env.FILEVORA_S3_REGION || 'us-east-1',
          bucket,
          accessKeyId: process.env.FILEVORA_S3_ACCESS_KEY_ID || 'local',
          secretAccessKey:
            process.env.FILEVORA_S3_SECRET_ACCESS_KEY || 'localpassword',
          forcePathStyle: true,
        },
      },
      database: { url: `sqlite://${path.join(root, 's3-meta.sqlite')}` },
      queue: { redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379' },
      processing: { mode: 'sync', spawn: 'never' },
      signingSecrets: [secret],
      upload: { chunkBytes: 64 * 1024 },
    });
    try {
      const uploadedDirect = await upload(remote);
      if (uploadedDirect.uploadState !== 'verified')
        fail('S3 buffered upload did not verify');

      // Presigned multipart parts come from createDirectUpload; createUpload
      // always returns chunked-http sessions that proxy parts through the host.
      const multi = await remote.createDirectUpload(
        {
          filename: 'dot.png',
          mimeType: 'image/png',
          bytes: png.length,
          mode: 'multipart',
        },
        { principal },
      );
      const part = multi.parts?.[0];
      if (!part) fail('S3 multipart upload did not return a part URL');
      const put = await globalThis.fetch(part.url, {
        method: 'PUT',
        body: png,
      });
      if (!put.ok) fail(`S3 part upload failed ${put.status}`);
      const etag = put.headers.get('etag');
      if (!etag) fail('S3 part upload did not return an etag');
      const uploaded = await remote.completeDirectUpload(
        multi.uploadId,
        { parts: [{ partNumber: part.partNumber, etag }] },
        { principal },
      );
      if (uploaded.uploadState !== 'verified')
        fail('S3 presigned upload did not verify');
    } finally {
      await remote.close();
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

async function upload(files) {
  const session = await files.createUpload(
    { filename: 'dot.png', mimeType: 'image/png', bytes: png.length },
    { principal },
  );
  await files.writePart(session.id, 1, png, { principal });
  return files.completeUpload(session.id, {}, { principal });
}

globalThis.console.log('pack smoke ok');
