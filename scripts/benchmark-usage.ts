/**
 * Benchmark `files.getUsage` on a large tenant (default 100_000 rows) on PostgreSQL.
 *
 * Prerequisites:
 *   pnpm services:up   # or any Postgres that matches FILEVORA_POSTGRES_URL
 *   REDIS_URL=redis://127.0.0.1:16379
 *   FILEVORA_POSTGRES_URL=postgres://filevora:filevora@127.0.0.1:15432/filevora
 *
 * Run:
 *   REDIS_URL=… FILEVORA_POSTGRES_URL=… node --experimental-strip-types scripts/benchmark-usage.ts
 *   FILEVORA_USAGE_BENCH_FILES=100000  # optional size override
 *
 * Seeds via bulk SQL (not 100k real uploads). Prints cold and warm (cached) latencies
 * and `EXPLAIN (ANALYZE, BUFFERS)` for the counted-bytes aggregate.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createFiles } from '../packages/filevora/dist/server/index.js';
import { openPostgres } from '../packages/filevora/dist/metadata/postgres-sql.js';
import { startS3Emulator } from '../packages/filevora/dist/storage/s3-emulator.js';

const fileCount = Math.max(
  1,
  Number(process.env.FILEVORA_USAGE_BENCH_FILES ?? 100_000),
);
const postgresUrl = process.env.FILEVORA_POSTGRES_URL?.trim();
const redisUrl = process.env.REDIS_URL?.trim() || 'redis://127.0.0.1:16379';

if (!postgresUrl) {
  console.error('FILEVORA_POSTGRES_URL is required.');
  process.exit(2);
}

const schema = `filevora_usage_bench_${Date.now()}_${process.pid}`;
const dir = mkdtempSync(path.join(tmpdir(), 'filevora-usage-bench-'));
const emulator = await startS3Emulator({
  bucket: 'filevora-bench',
  secret: 'test-secret-value',
});

const files = createFiles({
  env: 'test',
  signingSecrets: ['filevora-bench-signing-secret'],
  queue: { redisUrl },
  usage: { cacheTtlSeconds: 30 },
  storage: {
    s3: {
      endpoint: emulator.url,
      bucket: 'filevora-bench',
      region: 'us-east-1',
      accessKeyId: 'test',
      secretAccessKey: 'test-secret-value',
      forcePathStyle: true,
    },
  },
  database: { url: postgresUrl, schema },
  processing: { mode: 'sync', spawn: 'never' },
});

const principal = { id: 'bench-user', tenantId: 'bench-tenant' };

try {
  await files.migrate();
  const sql = await openPostgres(postgresUrl, schema);
  const now = new Date().toISOString();
  const batch = 1000;
  const seedStarted = performance.now();
  for (let offset = 0; offset < fileCount; offset += batch) {
    const n = Math.min(batch, fileCount - offset);
    const values: string[] = [];
    const params: unknown[] = [];
    for (let i = 0; i < n; i += 1) {
      const idx = offset + i;
      const id = `file_bench_${idx}`;
      values.push(
        '(?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, NULL, ?, 0, ?, ?, NULL)',
      );
      params.push(
        id,
        principal.tenantId,
        principal.id,
        `f-${idx}.bin`,
        'application/octet-stream',
        'application/octet-stream',
        1024 + (idx % 100),
        'private',
        'verified',
        'ready',
        '{}',
        now,
        now,
      );
    }
    // Raw Postgres connection — use the physical table name (no host-sql rewrite).
    await sql.run(
      `INSERT INTO filevora_assets (
        id, tenant_id, owner_id, original_name, declared_mime, detected_mime, bytes, checksum,
        original_object_key, visibility, upload_state, processing_state, preset, metadata_json,
        pinned, created_at, updated_at, deleted_at
      ) VALUES ${values.join(',')}`,
      params,
    );
  }
  await sql.close();
  const seedMs = performance.now() - seedStarted;

  const explainSql = await openPostgres(postgresUrl, schema);
  let explainCountedBytes: string[] = [];
  try {
    const rows = await explainSql.all<{ 'QUERY PLAN': string }>(
      `EXPLAIN (ANALYZE, BUFFERS) SELECT COALESCE(SUM(bytes), 0) AS total FROM filevora_assets WHERE tenant_id = ? AND deleted_at IS NULL AND upload_state <> 'expired' AND upload_state <> 'aborted'`,
      [principal.tenantId],
    );
    explainCountedBytes = rows.map((row) => row['QUERY PLAN'] ?? '');
  } finally {
    await explainSql.close();
  }

  const coldStarted = performance.now();
  const cold = await files.getUsage({ principal }, { fresh: true });
  const coldMs = performance.now() - coldStarted;

  const warmStarted = performance.now();
  const warm = await files.getUsage({ principal });
  const warmMs = performance.now() - warmStarted;

  console.log(
    JSON.stringify(
      {
        driver: 'postgres',
        files: fileCount,
        seedMs: Math.round(seedMs),
        coldGetUsageMs: Math.round(coldMs * 100) / 100,
        warmGetUsageMs: Math.round(warmMs * 100) / 100,
        warmCached: warm.cached,
        quotaUsedBytes: cold.quota.usedBytes,
        filesCount: cold.files.count,
        explainCountedBytes,
        measuredAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
} finally {
  await files.close();
  await emulator.close();
  const cleanup = await openPostgres(postgresUrl, 'public');
  try {
    await cleanup.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } finally {
    await cleanup.close();
  }
  rmSync(dir, { recursive: true, force: true });
}
