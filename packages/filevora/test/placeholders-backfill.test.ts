/**
 * Placeholder backfill CLI and variant-first compute (ADR 0041 step 07).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import sharp from 'sharp';
import { runCli } from '../dist/cli/main.js';
import { runPlaceholdersBackfill } from '../dist/cli/placeholders-backfill.js';
import { runDoctor } from '../dist/diagnostics/doctor.js';
import { getContentPlaceholder } from '../dist/placeholders/store.js';
import { backfillPlaceholderForFile } from '../dist/placeholders/backfill.js';
import { hostSql } from '../dist/metadata/host-sql.js';
import { openSqlite } from '../dist/metadata/sqlite.js';
import { createS3Storage } from '../dist/storage/s3.js';
import type { StorageDriver } from '../dist/types/index.js';
import { runWorker } from '../dist/worker/index.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { startLocalStack } from './local-stack.ts';

const principal = { id: 'user-ph-bf', tenantId: 'tenant-ph-bf' };

function openMeta(dir: string): DatabaseSync {
  return new DatabaseSync(path.join(dir, 'meta.sqlite'));
}

function envFor(stack: {
  files: {
    config: {
      database: { url?: string };
      queue: { redisUrl?: string };
      storage: { s3: object };
    };
  };
}): Record<string, string> {
  const s3 = stack.files.config.storage.s3 as {
    endpoint?: string;
    bucket: string;
    region?: string;
    accessKeyId?: string;
    secretAccessKey?: string;
  };
  return {
    FILEVORA_ENV: 'test',
    FILEVORA_DATABASE_URL: stack.files.config.database.url ?? '',
    REDIS_URL: stack.files.config.queue.redisUrl ?? '',
    FILEVORA_S3_ENDPOINT: s3.endpoint ?? '',
    FILEVORA_S3_BUCKET: s3.bucket,
    FILEVORA_S3_REGION: s3.region ?? 'us-east-1',
    FILEVORA_S3_ACCESS_KEY_ID: s3.accessKeyId ?? 'test',
    FILEVORA_S3_SECRET_ACCESS_KEY: s3.secretAccessKey ?? 'test',
    FILEVORA_S3_FORCE_PATH_STYLE: 'true',
  };
}

async function cli(
  argv: string[],
  env: Record<string, string>,
): Promise<{ code: number; stdout: string }> {
  const stdout: string[] = [];
  const code = await runCli(argv, env, {
    stdout: (line) => stdout.push(line),
    stderr: () => undefined,
  });
  return { code, stdout: stdout.join('') };
}

function cliJson(stdout: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  assert.ok(start >= 0 && end > start, `expected JSON in stdout: ${stdout}`);
  return JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>;
}

function trackingStorage(inner: StorageDriver, reads: string[]): StorageDriver {
  return {
    ...inner,
    async getObject(key: string) {
      reads.push(key);
      return inner.getObject(key);
    },
  };
}

async function uploadProcessedPng(
  stack: Awaited<ReturnType<typeof startLocalStack>>,
  dir: string,
  background: { r: number; g: number; b: number } = { r: 30, g: 140, b: 220 },
): Promise<{ fileId: string; contentId: string }> {
  const files = stack.files;
  const body = await sharp({
    create: {
      width: 400,
      height: 300,
      channels: 3,
      background,
    },
  })
    .png()
    .toBuffer();
  const session = await files.createUpload(
    {
      filename: 'backfill.png',
      mimeType: 'image/png',
      bytes: body.byteLength,
    },
    { principal },
  );
  await files.writePart(session.id, 1, body, { principal });
  const record = await files.completeUpload(session.id, {}, { principal });
  await files.process(record.id, {}, { principal });
  await runWorker({ once: true, options: workerConfigOptions(files.config) });
  const sql = openSqlite(path.join(dir, 'meta.sqlite'));
  try {
    const row = await sql.get<{ content_id: string | null }>(
      'SELECT content_id FROM filevora_assets WHERE id = ?',
      [record.id],
    );
    assert.ok(row?.content_id);
    return { fileId: record.id, contentId: row.content_id };
  } finally {
    await sql.close();
  }
}

test('placeholders backfill dry-run counts missing content rows', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-ph-bf-dry-'));
  const stack = await startLocalStack(dir, {
    dedup: { mode: 'share' },
    processing: { mode: 'worker', spawn: 'never' },
    defaults: { allowedMimeTypes: ['image/png'] },
  });
  const env = envFor(stack);
  try {
    const { contentId } = await uploadProcessedPng(stack, dir);
    const db = openMeta(dir);
    db.prepare(
      'UPDATE filevora_contents SET placeholder_json = NULL WHERE id = ?',
    ).run(contentId);
    db.close();

    const out = await cli(
      [
        'placeholders',
        'backfill',
        '--tenant',
        principal.tenantId,
        '--dry-run',
        '--json',
      ],
      env,
    );
    assert.equal(out.code, 0);
    const body = cliJson(out.stdout);
    assert.equal(body.dryRun, true);
    assert.equal(body.candidates, 1);
    assert.equal(body.filled, 0);

    const doctor = await runDoctor({ env: 'test' }, env);
    const ph = doctor.checks.find((check) => check.id === 'placeholders');
    assert.ok(ph);
    assert.equal(ph?.status, 'warn');
    assert.match(ph?.message ?? '', /Missing placeholders/);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('backfill reads thumbnail variant not the original object', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-ph-bf-var-'));
  const stack = await startLocalStack(dir, {
    dedup: { mode: 'share' },
    processing: { mode: 'worker', spawn: 'never' },
    defaults: { allowedMimeTypes: ['image/png'] },
  });
  try {
    const { fileId, contentId } = await uploadProcessedPng(stack, dir);
    const db = openMeta(dir);
    const original = db
      .prepare('SELECT original_object_key FROM filevora_assets WHERE id = ?')
      .get(fileId) as { original_object_key: string };
    const thumb = db
      .prepare(
        `SELECT storage_key FROM filevora_asset_versions
         WHERE file_id = ? AND name = 'thumbnail' AND status = 'ready'`,
      )
      .get(fileId) as { storage_key: string };
    db.prepare(
      'UPDATE filevora_contents SET placeholder_json = NULL WHERE id = ?',
    ).run(contentId);
    db.close();
    assert.ok(thumb?.storage_key);
    assert.notEqual(thumb.storage_key, original.original_object_key);

    const reads: string[] = [];
    const inner = createS3Storage(stack.files.config.storage.s3);
    const storage = trackingStorage(inner, reads);
    const sql = hostSql(openSqlite(path.join(dir, 'meta.sqlite')));
    try {
      const file = await sql.get<{
        id: string;
        tenant_id: string;
        detected_mime: string | null;
        original_object_key: string | null;
        content_id: string | null;
      }>(
        'SELECT id, tenant_id, detected_mime, original_object_key, content_id FROM filevora_assets WHERE id = ?',
        [fileId],
      );
      assert.ok(file);
      const placeholder = await backfillPlaceholderForFile({
        sql,
        storage,
        config: stack.files.config,
        file: {
          id: file.id,
          tenant_id: file.tenant_id,
          detected_mime: file.detected_mime,
          original_object_key: file.original_object_key,
          content_id: file.content_id,
        },
      });
      assert.ok(placeholder);
      assert.equal(placeholder!.source, 'thumbnail');
      assert.ok(reads.includes(thumb.storage_key));
      assert.ok(!reads.includes(original.original_object_key));
    } finally {
      await sql.close();
      await storage.close?.();
    }
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('backfill CLI resumes with --limit and resumeAfter cursor', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-ph-bf-resume-'));
  const stack = await startLocalStack(dir, {
    dedup: { mode: 'share' },
    processing: { mode: 'worker', spawn: 'never' },
    defaults: { allowedMimeTypes: ['image/png'] },
  });
  try {
    const firstUpload = await uploadProcessedPng(stack, dir, {
      r: 30,
      g: 140,
      b: 220,
    });
    const secondUpload = await uploadProcessedPng(stack, dir, {
      r: 200,
      g: 40,
      b: 10,
    });
    const db = openMeta(dir);
    db.prepare('UPDATE filevora_contents SET placeholder_json = NULL').run();
    db.close();

    const firstPass = await runPlaceholdersBackfill(stack.files.config, {
      tenantId: principal.tenantId,
      limit: 1,
    });
    assert.equal(firstPass.filled, 1);
    assert.ok(firstPass.resumeAfter);

    const secondPass = await runPlaceholdersBackfill(stack.files.config, {
      tenantId: principal.tenantId,
      resumeAfter: firstPass.resumeAfter,
    });
    assert.equal(secondPass.filled, 1);

    const sql = openSqlite(path.join(dir, 'meta.sqlite'));
    try {
      const a = await getContentPlaceholder(sql, firstUpload.contentId);
      const b = await getContentPlaceholder(sql, secondUpload.contentId);
      assert.ok(a);
      assert.ok(b);
    } finally {
      await sql.close();
    }
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
