/**
 * 1.10 folders doctor check and optional parentId (ADR 0042 step 08).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runDoctor } from '../dist/diagnostics/doctor.js';
import { hostSql } from '../dist/metadata/host-sql.js';
import { openSqlite } from '../dist/metadata/sqlite.js';
import { WEBHOOK_EVENT_NAMES } from '../dist/webhooks/deliver.js';
import { buildWebhookBody, webhookProgress } from '../dist/webhooks/payload.js';
import {
  s3StorageFromEmulator,
  startLocalStack,
  storedSqliteDatabase,
  TEST_REDIS_URL,
  TEST_SIGNING_SECRETS,
} from './local-stack.ts';
import { PNG } from './trash-helpers.ts';

const ctx = { principal: { id: 'user-a', tenantId: 'tenant-a' } };
const doctorEnv = { FILEVORA_ENV: 'test', NODE_ENV: 'test' };
const LOG_ONLY_EVENTS = [
  'folder.created',
  'folder.renamed',
  'folder.moved',
  'folder.trashed',
  'folder.restored',
  'folder.deleted',
  'file.moved',
  'file.renamed',
] as const;

test('folder lifecycle names stay out of the webhook event lists', () => {
  const names = WEBHOOK_EVENT_NAMES as readonly string[];
  const notify = readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      '../src/webhooks/notify.ts',
    ),
    'utf8',
  );
  const start = notify.indexOf('const WEBHOOK_EVENT_SET');
  const end = notify.indexOf(']);', start);
  assert.ok(start >= 0 && end > start);
  const setBlock = notify.slice(start, end);
  for (const name of LOG_ONLY_EVENTS) {
    assert.equal(names.includes(name), false, name);
    assert.equal(setBlock.includes(`'${name}'`), false, name);
  }
});

function doctorOptions(dir: string, emulatorUrl: string, folders?: boolean) {
  return {
    env: 'test' as const,
    database: storedSqliteDatabase(dir),
    queue: { redisUrl: TEST_REDIS_URL },
    storage: s3StorageFromEmulator(emulatorUrl),
    signingSecrets: [...TEST_SIGNING_SECRETS],
    ...(folders === undefined ? {} : { defaults: { folders } }),
  };
}

test('doctor folders check passes with the default config', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-fld-doc-'));
  const stack = await startLocalStack(dir);
  try {
    const report = await runDoctor(
      doctorOptions(dir, stack.emulatorUrl),
      doctorEnv,
    );
    const folders = report.checks.find((check) => check.id === 'folders');
    assert.ok(folders);
    assert.equal(folders.status, 'pass');
    assert.equal(folders.required, false);
    assert.match(folders.message, /off/);
    assert.match(folders.message, /FOLDERS_DISABLED/);
    assert.equal(report.ok, true);

    const enabled = await runDoctor(
      doctorOptions(dir, stack.emulatorUrl, true),
      doctorEnv,
    );
    const on = enabled.checks.find((check) => check.id === 'folders');
    assert.equal(on?.status, 'pass');
    assert.equal(on?.required, false);
    assert.match(on?.message ?? '', /filevora_folders/);
    assert.match(on?.message ?? '', /stay at the root until moved/);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('webhook progress includes parentId and keeps schemaVersion 1', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-fld-hook-'));
  const stack = await startLocalStack(dir, { defaults: { folders: true } });
  try {
    const folder = await stack.files.createFolder({ name: 'Docs' }, ctx);
    const nested = await stack.files.createUpload(
      {
        filename: 'dot.png',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
        parentId: folder.id,
      },
      ctx,
    );
    const root = await stack.files.createUpload(
      {
        filename: 'root.png',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
      },
      ctx,
    );
    const sql = hostSql(openSqlite(path.join(dir, 'meta.sqlite')));
    try {
      const inFolder = await webhookProgress(
        sql,
        stack.files.config,
        nested.fileId,
      );
      const atRoot = await webhookProgress(
        sql,
        stack.files.config,
        root.fileId,
      );
      assert.equal(inFolder.schemaVersion, 1);
      assert.equal(atRoot.schemaVersion, 1);
      assert.equal(inFolder.fileId, nested.fileId);
      assert.equal(inFolder.parentId, folder.id);
      assert.equal(atRoot.parentId, null);
      const wrapped = buildWebhookBody(inFolder, 'processing.completed');
      const wrappedRoot = buildWebhookBody(atRoot, 'upload.completed');
      assert.equal(wrapped.schemaVersion, 1);
      assert.equal(wrappedRoot.schemaVersion, 1);
      assert.equal(wrapped.parentId, folder.id);
      assert.equal(wrappedRoot.parentId, null);
    } finally {
      await sql.close();
    }
    const snap = await stack.files.processingSnapshot(nested.fileId, ctx);
    assert.equal(snap.schemaVersion, 1);
    assert.equal(snap.parentId, folder.id);
    const rootSnap = await stack.files.processingSnapshot(root.fileId, ctx);
    assert.equal(rootSnap.schemaVersion, 1);
    assert.equal(rootSnap.parentId, null);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
