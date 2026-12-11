// Feature set: stored. Object bytes go to S3 or MinIO through the SDK API (no HTTP server).
// With FILES_S3_ENDPOINT set, this uses that bucket and Redis (REDIS_URL). Without it, the
// in-process S3 emulator and synchronous processing run instead, so the recipe needs no services.
import { createTestFiles } from 'filevora/testing';
import { filesFromEnv } from '../shared/env.ts';
import { directSmoke } from '../shared/direct.ts';

const useRealS3 = Boolean(
  process.env.FILES_S3_ENDPOINT ?? process.env.FILEVORA_S3_ENDPOINT,
);
const harness = useRealS3 ? undefined : await createTestFiles();
const files = harness?.files ?? filesFromEnv();

try {
  await directSmoke(files, { id: 'user-s3', tenantId: 'tenant-s3' });
  process.stdout.write(
    `${JSON.stringify({ ok: true, recipe: 's3-compatible' })}\n`,
  );
} finally {
  await (harness ? harness.close() : files.close());
}
