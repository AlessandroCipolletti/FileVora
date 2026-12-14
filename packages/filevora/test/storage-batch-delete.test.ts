import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { FileSdkError } from '../dist/errors/error.js';
import { tenantPath } from '../dist/ids.js';
import { deleteByPrefix, deleteKeys } from '../dist/storage/batch-delete.js';
import { createS3Storage } from '../dist/storage/s3.js';
import { startS3Emulator } from '../dist/storage/s3-emulator.js';
import { openStorage } from '../dist/storage/stage.js';
import { createTestFiles, sampleMp4 } from '../dist/testing/index.js';
import type { StorageDriver } from '../dist/types/index.js';

// Assembled at runtime so secret scanners do not flag this fake access key id.
const FAKE_KEY_ID = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');

const BUCKET = 'batch-delete';
const SECRET = 'batch-delete-secret-value';

async function emulatedStorage(
  failDeleteKeys?: (key: string) => boolean,
): Promise<{
  storage: StorageDriver;
  stats: { deleteObjects: number; deleteObject: number };
  close: () => Promise<void>;
}> {
  const emulator = await startS3Emulator({
    bucket: BUCKET,
    secret: SECRET,
    ...(failDeleteKeys ? { failDeleteKeys } : {}),
  });
  const storage = createS3Storage({
    endpoint: emulator.url,
    bucket: BUCKET,
    region: 'us-east-1',
    accessKeyId: 'test',
    secretAccessKey: SECRET,
    forcePathStyle: true,
  } as Parameters<typeof createS3Storage>[0]);
  return {
    storage,
    stats: emulator.stats,
    async close() {
      await storage.close?.();
      await emulator.close();
    },
  };
}

async function putMany(
  storage: StorageDriver,
  keys: string[],
  concurrency = 32,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < keys.length) {
        const key = keys[next] as string;
        next += 1;
        await storage.putObject({
          key,
          body: Buffer.from('x'),
          contentType: 'application/octet-stream',
        });
      }
    }),
  );
}

function range(count: number, make: (index: number) => string): string[] {
  return Array.from({ length: count }, (_, index) => make(index));
}

/** The emulator driver without `deleteObjects`, like an older host driver. */
function withoutBatch(storage: StorageDriver): StorageDriver {
  const { deleteObjects: _omit, ...rest } = storage;
  return rest as StorageDriver;
}

test('deleteByPrefix batches 3000 keys into DeleteObjects requests of 1000', async () => {
  const { storage, stats, close } = await emulatedStorage();
  try {
    const doomed = range(3000, (index) => `t/f_x/seg_${index}.m4s`);
    const kept = range(5, (index) => `t/g_${index}.bin`);
    await putMany(storage, [...doomed, ...kept]);
    const result = await deleteByPrefix(storage, 't/f_');
    assert.equal(result.deleted, 3000);
    assert.deepEqual(result.errors, []);
    assert.equal(stats.deleteObjects, 3);
    assert.equal(stats.deleteObject, 0);
    assert.equal((await storage.list('t/f_')).length, 0);
    assert.deepEqual(
      (await storage.list('t/g_')).map((item) => item.key).sort(),
      kept.sort(),
    );
  } finally {
    await close();
  }
});

test('deleteByPrefix keep predicate preserves the original', async () => {
  const { storage, close } = await emulatedStorage();
  try {
    await putMany(storage, [
      't/f_original.mp4',
      't/f_thumb-1.webp',
      't/f_hls/pkg/master.m3u8',
      "t/f_odd & <name>'s.txt",
    ]);
    const result = await deleteByPrefix(storage, 't/f_', {
      keep: (key) => key.includes('_original.'),
    });
    assert.equal(result.deleted, 3);
    assert.deepEqual(
      (await storage.list('t/')).map((item) => item.key),
      ['t/f_original.mp4'],
    );
  } finally {
    await close();
  }
});

test('per-key DeleteObjects failures are returned, not thrown', async () => {
  const refused = new Set(['t/f_7.bin', 't/f_1500.bin']);
  const { storage, close } = await emulatedStorage((key) => refused.has(key));
  try {
    const keys = range(2000, (index) => `t/f_${index}.bin`);
    await putMany(storage, keys);
    const result = await deleteByPrefix(storage, 't/f_');
    assert.equal(result.deleted, 1998);
    assert.equal(result.errors.length, 2);
    assert.deepEqual(
      result.errors.map((error) => error.key).sort(),
      [...refused].sort(),
    );
    for (const error of result.errors) assert.equal(error.code, 'AccessDenied');
    assert.deepEqual(
      (await storage.list('t/')).map((item) => item.key).sort(),
      [...refused].sort(),
    );
  } finally {
    await close();
  }
});

test('a driver without deleteObjects falls back to bounded per-key deletes', async () => {
  const refused = new Set(['t/f_3.bin']);
  const emulated = await emulatedStorage((key) => refused.has(key));
  const storage = withoutBatch(emulated.storage);
  try {
    assert.equal(storage.deleteObjects, undefined);
    const keys = range(40, (index) => `t/f_${index}.bin`);
    await putMany(storage, [...keys, 't/g_keep.bin']);
    const result = await deleteByPrefix(storage, 't/f_');
    assert.equal(result.deleted, 39);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0]?.key, 't/f_3.bin');
    assert.equal(result.errors[0]?.code, 'STORAGE_UNAVAILABLE');
    assert.equal(emulated.stats.deleteObjects, 0);
    assert.equal(emulated.stats.deleteObject, 40);
    assert.deepEqual(
      (await storage.list('t/')).map((item) => item.key).sort(),
      ['t/f_3.bin', 't/g_keep.bin'],
    );
    const direct = await deleteKeys(storage, [
      't/g_keep.bin',
      '',
      't/g_keep.bin',
    ]);
    assert.deepEqual(direct, { deleted: 1, errors: [] });
  } finally {
    await emulated.close();
  }
});

test('deleteByPrefix refuses bucket-wide and tenant-wide prefixes', async () => {
  const { storage, stats, close } = await emulatedStorage();
  try {
    await putMany(storage, ['tenantonly/x_1.bin']);
    for (const prefix of ['', 'tenantonly', 'tenantonly/', '/x_']) {
      await assert.rejects(
        deleteByPrefix(storage, prefix),
        (error: unknown) =>
          error instanceof FileSdkError && error.code === 'INVALID_CONFIG',
      );
    }
    assert.equal(stats.deleteObjects + stats.deleteObject, 0);
    assert.equal((await storage.list('tenantonly/')).length, 1);
  } finally {
    await close();
  }
});

test('deleteByPrefix alsoDelete removes keys the listing does not return', async () => {
  const { storage, stats, close } = await emulatedStorage();
  try {
    await putMany(storage, ['t/f_a.bin', 'elsewhere/original.bin']);
    const result = await deleteByPrefix(storage, 't/f_', {
      alsoDelete: ['elsewhere/original.bin', 't/f_a.bin'],
    });
    assert.deepEqual(result, { deleted: 2, errors: [] });
    assert.equal(stats.deleteObjects, 1);
    assert.deepEqual(await storage.list('elsewhere/'), []);
  } finally {
    await close();
  }
});

/**
 * A minimal S3-compatible endpoint whose DeleteObjects answers with `status`
 * and `code`; single DELETE always succeeds. Counts requests per operation.
 */
async function fakeGateway(
  status: number,
  code: string,
  message: string,
): Promise<{
  storage: StorageDriver;
  counts: { batch: number; single: number };
  close: () => Promise<void>;
}> {
  const counts = { batch: 0, single: 0 };
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://gateway');
      if (req.method === 'POST' && url.searchParams.has('delete')) {
        counts.batch += 1;
        res.writeHead(status, { 'content-type': 'application/xml' });
        res.end(
          `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`,
        );
        return;
      }
      if (req.method === 'DELETE') {
        counts.single += 1;
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(400);
      res.end();
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : 0;
  const storage = createS3Storage({
    endpoint: `http://127.0.0.1:${port}`,
    bucket: BUCKET,
    region: 'us-east-1',
    accessKeyId: 'test',
    secretAccessKey: SECRET,
    forcePathStyle: true,
  } as Parameters<typeof createS3Storage>[0]);
  return {
    storage,
    counts,
    async close() {
      await storage.close?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('a gateway without DeleteObjects (501) falls back to single deletes', async () => {
  const gateway = await fakeGateway(501, 'NotImplemented', 'not here');
  try {
    const keys = range(1500, (index) => `t/f_${index}.bin`);
    const result = await gateway.storage.deleteObjects?.(keys);
    assert.deepEqual(result, { deleted: 1500, errors: [] });
    assert.equal(gateway.counts.batch, 2);
    assert.equal(gateway.counts.single, 1500);
  } finally {
    await gateway.close();
  }
});

test('a refused DeleteObjects request reports every key, redacted, without throwing', async () => {
  const gateway = await fakeGateway(
    403,
    'AccessDenied',
    'denied for Bearer abc.def.ghi',
  );
  try {
    const result = await gateway.storage.deleteObjects?.([
      't/f_1.bin',
      't/f_2.bin',
      't/f_1.bin',
    ]);
    assert.equal(result?.deleted, 0);
    assert.deepEqual(
      result?.errors.map((error) => error.key),
      ['t/f_1.bin', 't/f_2.bin'],
    );
    for (const error of result?.errors ?? []) {
      assert.equal(error.code, 'STORAGE_UNAVAILABLE');
      assert.doesNotMatch(error.message, /abc\.def\.ghi/);
    }
    assert.equal(gateway.counts.single, 0);
  } finally {
    await gateway.close();
  }
});

test('a custom driver whose deleteObjects throws gets every key reported, redacted', async () => {
  let calls = 0;
  const driver = {
    async deleteObjects() {
      calls += 1;
      throw new Error(`batch refused for ${FAKE_KEY_ID}`);
    },
    async deleteObject() {
      throw new Error('deleteObject must not be called after deleteObjects');
    },
  } as unknown as StorageDriver;
  const result = await deleteKeys(driver, [
    't/a.bin',
    't/b.bin',
    't/a.bin',
    '',
  ]);
  assert.equal(calls, 1);
  assert.equal(result.deleted, 0);
  assert.deepEqual(
    result.errors.map((error) => error.key),
    ['t/a.bin', 't/b.bin'],
  );
  for (const error of result.errors) {
    assert.equal(error.code, 'STORAGE_UNAVAILABLE');
    assert.ok(!error.message.includes(FAKE_KEY_ID), error.message);
  }
  assert.deepEqual(await deleteKeys(driver, ['', '']), {
    deleted: 0,
    errors: [],
  });
  assert.equal(calls, 1, 'no request for an empty key list');
});

test('a failed part delete makes abortUpload throw STORAGE_UNAVAILABLE and a retry succeeds', async () => {
  let refuse = true;
  const emulator = await startS3Emulator({
    bucket: BUCKET,
    secret: SECRET,
    failDeleteKeys: (key) => refuse && key.endsWith('_part-1.bin'),
  });
  const testFiles = await createTestFiles({
    storage: {
      s3: {
        endpoint: emulator.url,
        bucket: BUCKET,
        secretAccessKey: SECRET,
      },
    },
  } as Parameters<typeof createTestFiles>[0]);
  const { files, principal } = testFiles;
  const ctx = { principal };
  try {
    const body = new TextEncoder().encode('a,b\n1,2\n');
    const session = await files.createUpload(
      { filename: 'rows.csv', mimeType: 'text/csv', bytes: body.byteLength },
      ctx,
    );
    await files.writePart(session.id, 1, body, ctx);
    await assert.rejects(
      files.abortUpload(session.id, ctx),
      (error: unknown) =>
        error instanceof FileSdkError &&
        error.code === 'STORAGE_UNAVAILABLE' &&
        error.httpStatus === 503,
    );
    refuse = false;
    await files.abortUpload(session.id, ctx);
  } finally {
    await testFiles.close();
    await emulator.close();
  }
});

test('permanent delete and trash purge remove every object of the file', async (t) => {
  let mp4: Uint8Array;
  try {
    mp4 = await sampleMp4();
  } catch {
    t.skip('ffmpeg is not available');
    return;
  }
  const testFiles = await createTestFiles();
  const { files, principal } = testFiles;
  const storage = await openStorage(files.config.storage);
  const ctx = { principal };
  const upload = async () => {
    const session = await files.createUpload(
      {
        filename: 'clip.mp4',
        mimeType: 'video/mp4',
        bytes: mp4.byteLength,
        preset: 'thumbnails',
      },
      ctx,
    );
    await files.writePart(session.id, 1, mp4, ctx);
    return files.completeUpload(session.id, {}, ctx);
  };
  try {
    const first = await upload();
    const prefix = `${tenantPath(principal.tenantId)}/${first.id}_`;
    // An untracked derived object under the same prefix goes too.
    await storage.putObject({
      key: `${prefix}hls/pkg/seg_00001.m4s`,
      body: Buffer.from('x'),
      contentType: 'video/iso.segment',
    });
    assert.ok((await storage.list(prefix)).length >= 3);
    await files.delete(first.id, ctx, { permanent: true });
    assert.deepEqual(await storage.list(prefix), []);

    const second = await upload();
    const secondPrefix = `${tenantPath(principal.tenantId)}/${second.id}_`;
    assert.ok((await storage.list(secondPrefix)).length >= 2);
    await files.trash(second.id, ctx);
    assert.ok((await storage.list(secondPrefix)).length >= 2);
    await files.purge(second.id, ctx);
    assert.deepEqual(await storage.list(secondPrefix), []);
  } finally {
    await storage.close?.();
    await testFiles.close();
  }
});

test('DeleteObjects removes 2500 keys on MinIO', async (t) => {
  const endpoint = process.env.FILEVORA_S3_ENDPOINT;
  if (!endpoint) {
    t.skip('FILEVORA_S3_ENDPOINT is not set');
    return;
  }
  const region = process.env.FILEVORA_S3_REGION ?? 'us-east-1';
  const accessKeyId = process.env.FILEVORA_S3_ACCESS_KEY_ID ?? 'local';
  const secretAccessKey =
    process.env.FILEVORA_S3_SECRET_ACCESS_KEY ?? 'localpassword';
  const bucket = process.env.FILEVORA_S3_BUCKET ?? 'filevora-ci';
  const client = new S3Client({
    region,
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });
  await client
    .send(new CreateBucketCommand({ Bucket: bucket }))
    .catch(() => undefined);
  client.destroy();
  const storage = createS3Storage({
    endpoint,
    bucket,
    region,
    accessKeyId,
    secretAccessKey,
    forcePathStyle: true,
  } as Parameters<typeof createS3Storage>[0]);
  const root = `batch-delete-${randomBytes(6).toString('hex')}`;
  try {
    const keys = range(2500, (index) => `${root}/f_hls/pkg/seg_${index}.m4s`);
    await putMany(storage, [...keys, `${root}/g_keep.bin`]);
    const result = await deleteByPrefix(storage, `${root}/f_`);
    assert.deepEqual(result.errors, []);
    assert.equal(result.deleted, 2500);
    assert.equal((await storage.list(`${root}/f_`)).length, 0);
    assert.equal((await storage.list(`${root}/`)).length, 1);
  } finally {
    await deleteKeys(storage, [`${root}/g_keep.bin`]);
    await storage.close?.();
  }
});
