/**
 * Doctor dedup checks (ADR 0039 step 06).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runDoctor } from '../dist/diagnostics/doctor.js';
import { createId, nowIso } from '../dist/ids.js';
import type { Files } from '../dist/server/index.js';
import { uploadPng } from './trash-helpers.ts';
import { startLocalStack } from './local-stack.ts';

const tenantId = 'tenant-dedup-doc';

function openMeta(dir: string): DatabaseSync {
  return new DatabaseSync(path.join(dir, 'meta.sqlite'));
}

function envFor(stack: { files: Files }): Record<string, string> {
  const s3 = stack.files.config.storage.s3;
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

async function runDedupDoctor(
  stack: { files: Files },
  dedupOverrides: Record<string, unknown> = {},
) {
  return runDoctor(
    {
      env: 'test',
      dedup: {
        mode: 'share',
        scope: 'owner',
        instantUpload: false,
        discloseToUploader: false,
        reuseDescriptions: true,
        ...dedupOverrides,
      },
    },
    envFor(stack),
  );
}

test('doctor reports dedup.mode and fails on refcount corruption', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-dedup-doc-'));
  const stack = await startLocalStack(dir, {
    dedup: { mode: 'return-existing', scope: 'tenant' },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    await uploadPng(stack.files, { id: 'u', tenantId });
    const ok = await runDedupDoctor(stack, {
      mode: 'return-existing',
      scope: 'tenant',
    });
    const dedup = ok.checks.find((check) => check.id === 'dedup');
    assert.ok(dedup);
    assert.equal(dedup?.status, 'pass');
    assert.match(dedup?.message ?? '', /dedup\.mode=return-existing/);
    assert.match(dedup?.message ?? '', /scope=tenant/);

    const contentId = createId('cnt');
    const now = nowIso();
    const db = openMeta(dir);
    db.prepare(
      `INSERT INTO filevora_contents (
        id, tenant_id, checksum, bytes, detected_mime, storage_key,
        ref_count, purge_state, created_at, updated_at
      ) VALUES (?, ?, ?, 100, 'image/png', 'k', 2, 'active', ?, ?)`,
    ).run(contentId, tenantId, 'a'.repeat(64), now, now);
    db.close();

    const bad = await runDedupDoctor(stack);
    const ref = bad.checks.find((check) => check.id === 'dedup-refcount');
    assert.ok(ref);
    assert.equal(ref?.status, 'fail');
    assert.match(ref?.message ?? '', new RegExp(contentId));
    assert.equal(bad.ok, false);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor fails on zero-ref active content', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-dedup-doc-zero-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    await uploadPng(stack.files, { id: 'u', tenantId });
    await runDedupDoctor(stack);

    const contentId = createId('cnt');
    const now = nowIso();
    const db = openMeta(dir);
    db.prepare(
      `INSERT INTO filevora_contents (
        id, tenant_id, checksum, bytes, detected_mime, storage_key,
        ref_count, purge_state, created_at, updated_at
      ) VALUES (?, ?, ?, 10, 'text/plain', NULL, 0, 'active', ?, ?)`,
    ).run(contentId, tenantId, 'b'.repeat(64), now, now);
    db.close();

    const report = await runDedupDoctor(stack);
    const ref = report.checks.find((check) => check.id === 'dedup-refcount');
    assert.equal(ref?.status, 'fail');
    assert.match(ref?.message ?? '', new RegExp(contentId));
    assert.equal(report.ok, false);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
