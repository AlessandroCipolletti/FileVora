import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FileSdkError } from '../dist/errors/error.js';
import { createFilesHandler } from '../dist/http/index.js';
import { startLocalStack } from './local-stack.ts';
import { expectRejectsCode, uploadPng } from './trash-helpers.ts';

const dayMs = 86_400_000;

function rowOf(dir: string, id: string) {
  const db = new DatabaseSync(path.join(dir, 'meta.sqlite'));
  const row = db
    .prepare(
      'SELECT deleted_at, trashed_at, purge_after FROM filevora_assets WHERE id = ?',
    )
    .get(id) as {
    deleted_at: string | null;
    trashed_at: string | null;
    purge_after: string | null;
  };
  db.close();
  return row;
}

test('omitted trash policy follows the process config', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-policy-omit-'));
  const stack = await startLocalStack(dir, {
    trash: { enabled: false, retentionDays: 30 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  const principal = { id: 'user-a', tenantId: 'tenant-omit' };
  try {
    const deleted = await uploadPng(stack.files, principal, {
      filename: 'gone.png',
    });
    await stack.files.delete(deleted.id, { principal });
    const gone = rowOf(dir, deleted.id);
    assert.ok(gone.deleted_at);
    assert.equal(gone.trashed_at, null);

    const kept = await uploadPng(stack.files, principal, {
      filename: 'kept.png',
    });
    const trashed = await stack.files.trash(kept.id, { principal });
    assert.ok(trashed.trashedAt);
    const restored = await stack.files.restore(kept.id, { principal });
    assert.equal(restored.trashedAt, null);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('trashEnabled true soft-trashes DELETE and uses trashRetentionDays', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-policy-on-'));
  const stack = await startLocalStack(dir, {
    trash: { enabled: false, retentionDays: 30 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  const principal = { id: 'user-a', tenantId: 'tenant-on' };
  try {
    const record = await uploadPng(stack.files, principal);
    await stack.files.delete(record.id, {
      principal,
      policy: { trashEnabled: true, trashRetentionDays: 7 },
    });
    const trashed = await stack.files.get(
      record.id,
      { principal },
      { includeTrashed: true },
    );
    assert.ok(trashed.trashedAt);
    assert.ok(trashed.purgeAfter);
    assert.equal(
      Date.parse(trashed.purgeAfter) - Date.parse(trashed.trashedAt!),
      7 * dayMs,
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('trashEnabled false deletes permanently and refuses explicit trash', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-policy-off-'));
  const stack = await startLocalStack(dir, {
    trash: { enabled: true, retentionDays: 30 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  const principal = { id: 'user-a', tenantId: 'tenant-off' };
  const handler = createFilesHandler({
    files: stack.files,
    authenticate: async () => principal,
    authorize: async () => true,
    policy: async () => ({ trashEnabled: false }),
  });
  try {
    const deleted = await uploadPng(stack.files, principal, {
      filename: 'hard.png',
    });
    await stack.files.delete(deleted.id, {
      principal,
      policy: { trashEnabled: false },
    });
    const hard = rowOf(dir, deleted.id);
    assert.ok(hard.deleted_at);
    assert.equal(hard.trashed_at, null);

    const live = await uploadPng(stack.files, principal, {
      filename: 'live.png',
    });
    const before = rowOf(dir, live.id);
    const response = await handler(
      new Request(`http://app.local/files/${live.id}/trash`, {
        method: 'POST',
      }),
    );
    assert.equal(response.status, 409);
    const body = (await response.json()) as { code: string };
    assert.equal(body.code, 'TRASH_DISABLED');
    assert.deepEqual(rowOf(dir, live.id), before);

    await expectRejectsCode(
      stack.files.trashMany([live.id], {
        principal,
        policy: { trashEnabled: false },
      }),
      'TRASH_DISABLED',
    );
    await expectRejectsCode(
      stack.files.emptyTrash({ principal, policy: { trashEnabled: false } }),
      'TRASH_DISABLED',
    );
    assert.deepEqual(rowOf(dir, live.id), before);

    await stack.files.trash(live.id, { principal });
    const trashed = rowOf(dir, live.id);
    assert.ok(trashed.trashed_at);
    await expectRejectsCode(
      stack.files.restore(live.id, {
        principal,
        policy: { trashEnabled: false },
      }),
      'TRASH_DISABLED',
    );
    assert.deepEqual(rowOf(dir, live.id), trashed);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('permanent true purges while trashEnabled is true', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-policy-perm-'));
  const stack = await startLocalStack(dir, {
    trash: { enabled: false, retentionDays: 30 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  const principal = { id: 'user-a', tenantId: 'tenant-perm' };
  try {
    const record = await uploadPng(stack.files, principal);
    await stack.files.delete(
      record.id,
      { principal, policy: { trashEnabled: true } },
      { permanent: true },
    );
    const row = rowOf(dir, record.id);
    assert.ok(row.deleted_at);
    assert.equal(row.trashed_at, null);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two tenants on one Files instance can differ', async () => {
  const dir = mkdtempSync(
    path.join(tmpdir(), 'filevora-trash-policy-tenants-'),
  );
  const stack = await startLocalStack(dir, {
    trash: { enabled: false, retentionDays: 30 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  const soft = { id: 'user-a', tenantId: 'tenant-soft' };
  const hard = { id: 'user-b', tenantId: 'tenant-hard' };
  try {
    const softFile = await uploadPng(stack.files, soft, { filename: 'a.png' });
    const hardFile = await uploadPng(stack.files, hard, { filename: 'b.png' });
    await stack.files.delete(softFile.id, {
      principal: soft,
      policy: { trashEnabled: true, trashRetentionDays: 2 },
    });
    await stack.files.delete(hardFile.id, {
      principal: hard,
      policy: { trashEnabled: false },
    });
    const softRow = rowOf(dir, softFile.id);
    const hardRow = rowOf(dir, hardFile.id);
    assert.ok(softRow.trashed_at);
    assert.equal(softRow.deleted_at, null);
    assert.equal(
      Date.parse(softRow.purge_after!) - Date.parse(softRow.trashed_at!),
      2 * dayMs,
    );
    assert.ok(hardRow.deleted_at);
    assert.equal(hardRow.trashed_at, null);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('invalid trashRetentionDays does not change the file', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-policy-days-'));
  const stack = await startLocalStack(dir, {
    trash: { enabled: false, retentionDays: 30 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  const principal = { id: 'user-a', tenantId: 'tenant-days' };
  try {
    const record = await uploadPng(stack.files, principal);
    const before = rowOf(dir, record.id);
    const error = await expectRejectsCode(
      stack.files.delete(record.id, {
        principal,
        policy: { trashEnabled: true, trashRetentionDays: 0 },
      }),
      'INVALID_CONFIG',
    );
    assert.ok(error instanceof FileSdkError);
    assert.deepEqual(rowOf(dir, record.id), before);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
