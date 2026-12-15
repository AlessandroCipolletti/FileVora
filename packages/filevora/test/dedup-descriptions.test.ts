/**
 * Prompt § Tests (14) Description reuse on share.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Files } from '../dist/server/index.js';
import { uploadPng } from './trash-helpers.ts';
import { startLocalStack } from './local-stack.ts';

const principal = { id: 'desc-user', tenantId: 'tenant-desc' };

function openMeta(dir: string): DatabaseSync {
  return new DatabaseSync(path.join(dir, 'meta.sqlite'));
}

function seedDescription(
  dir: string,
  fileId: string,
  model: string,
  long: string,
): void {
  const db = openMeta(dir);
  db.prepare(
    `UPDATE filevora_assets SET
      description_long = ?, description_short = ?, description_status = 'done',
      description_model = ?, described_at = '2026-01-01T00:00:00.000Z'
     WHERE id = ?`,
  ).run(long, 'short', model, fileId);
  db.close();
}

async function openService(dedup: {
  reuseDescriptions?: boolean;
  descriptionsModel?: string;
}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-dedup-desc-'));
  const stack = await startLocalStack(dir, {
    dedup: {
      mode: 'share',
      reuseDescriptions: dedup.reuseDescriptions ?? true,
    },
    descriptions: dedup.descriptionsModel
      ? { model: dedup.descriptionsModel }
      : undefined,
    processing: { mode: 'sync', spawn: 'never' },
  });
  return { dir, stack, files: stack.files };
}

async function closeService(opened: {
  dir: string;
  stack: { files: Files; closeEmulator: () => Promise<void> };
}) {
  await opened.stack.files.close();
  await opened.stack.closeEmulator();
  rmSync(opened.dir, { recursive: true, force: true });
}

test('share copies description when model and settings match', async () => {
  const opened = await openService({});
  try {
    const model = opened.stack.files.config.descriptions.model;
    const first = await uploadPng(opened.files, principal, {
      filename: 'a.png',
    });
    seedDescription(opened.dir, first.id, model, 'Long description body');
    const second = await uploadPng(opened.files, principal, {
      filename: 'b.png',
    });
    assert.equal(second.dedupOutcome, 'shared');
    const record = await opened.files.get(second.id, { principal });
    assert.equal(record.description?.status, 'done');
    assert.equal(record.description?.long, 'Long description body');
    assert.equal(record.description?.model, model);
  } finally {
    await closeService(opened);
  }
});

test('share skips description reuse when reuseDescriptions is false', async () => {
  const opened = await openService({ reuseDescriptions: false });
  try {
    const model = opened.stack.files.config.descriptions.model;
    const first = await uploadPng(opened.files, principal, {
      filename: 'a.png',
    });
    seedDescription(opened.dir, first.id, model, 'Should not copy');
    const second = await uploadPng(opened.files, principal, {
      filename: 'b.png',
    });
    assert.equal(second.dedupOutcome, 'shared');
    const record = await opened.files.get(second.id, { principal });
    assert.notEqual(record.description?.long, 'Should not copy');
  } finally {
    await closeService(opened);
  }
});

test('share skips description when stored model differs from config', async () => {
  const opened = await openService({});
  try {
    const first = await uploadPng(opened.files, principal, {
      filename: 'a.png',
    });
    seedDescription(opened.dir, first.id, 'other-model-id', 'Stale model text');
    const second = await uploadPng(opened.files, principal, {
      filename: 'b.png',
    });
    assert.equal(second.dedupOutcome, 'shared');
    const record = await opened.files.get(second.id, { principal });
    assert.notEqual(record.description?.long, 'Stale model text');
  } finally {
    await closeService(opened);
  }
});
