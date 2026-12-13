import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runCleanup } from '../dist/retention/cleanup.js';
import { planRetention } from '../dist/retention/plan.js';
import { reopenLocalFiles, startLocalStack } from './local-stack.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('retention dry-run lists candidates and pins are kept', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-m9-'));
  const stack = await startLocalStack(dir, {
    upload: { chunkBytes: 64 * 1024 },
    processing: { mode: 'sync', spawn: 'never' },
    retention: { enabled: true, maxAgeDays: 1, gracePeriodDays: 0 },
  });
  const files = stack.files;
  try {
    const session = await files.createUpload(
      { filename: 'old.png', mimeType: 'image/png', bytes: PNG.byteLength },
      { principal },
    );
    await files.writePart(session.id, 1, PNG, { principal });
    const record = await files.completeUpload(session.id, {}, { principal });
    const db = new DatabaseSync(path.join(dir, 'meta.sqlite'));
    db.prepare('UPDATE filevora_assets SET created_at = ? WHERE id = ?').run(
      new Date(Date.now() - 3 * 86_400_000).toISOString(),
      record.id,
    );
    const preview = await files.retentionSweep({ dryRun: true }, { principal });
    assert.equal(preview.filesEligible, 1);
    assert.equal(preview.filesDeleted, 0);
    assert.equal(preview.items[0]?.reason, 'max-age');
    assert.equal((await files.get(record.id, { principal })).id, record.id);
    db.prepare('UPDATE filevora_assets SET pinned = 1 WHERE id = ?').run(
      record.id,
    );
    const pinned = await files.retentionSweep({ dryRun: true }, { principal });
    assert.equal(pinned.filesEligible, 0);
    db.prepare('UPDATE filevora_assets SET pinned = 0 WHERE id = ?').run(
      record.id,
    );
    const removed = await files.retentionSweep(
      { dryRun: false },
      { principal },
    );
    assert.equal(removed.filesDeleted, 1);
    await assert.rejects(files.get(record.id, { principal }));
    const untouched = planRetention(
      [
        {
          id: 'file_new',
          bytes: 10,
          pinned: 0,
          created_at: new Date().toISOString(),
          deleted_at: null,
          grace_until: null,
          trashed_at: null,
          purge_after: null,
          last_touch_at: null,
          original_object_key: 'k',
        },
      ],
      {
        enabled: true,
        maxAgeDays: null,
        unusedAfterDays: 1,
        gracePeriodDays: 7,
      },
      Date.now(),
    );
    assert.equal(untouched.length, 0);
    db.close();
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('retention grace > 0 moves candidates to trash; expired trash purges even when retention off', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-retain-grace-'));
  const stack = await startLocalStack(dir, {
    upload: { chunkBytes: 64 * 1024 },
    processing: { mode: 'sync', spawn: 'never' },
    retention: { enabled: true, maxAgeDays: 1, gracePeriodDays: 7 },
  });
  const files = stack.files;
  try {
    const session = await files.createUpload(
      { filename: 'old.png', mimeType: 'image/png', bytes: PNG.byteLength },
      { principal },
    );
    await files.writePart(session.id, 1, PNG, { principal });
    const record = await files.completeUpload(session.id, {}, { principal });
    const db = new DatabaseSync(path.join(dir, 'meta.sqlite'));
    db.prepare('UPDATE filevora_assets SET created_at = ? WHERE id = ?').run(
      new Date(Date.now() - 3 * 86_400_000).toISOString(),
      record.id,
    );
    const trashed = await files.retentionSweep(
      { dryRun: false },
      { principal },
    );
    assert.equal(trashed.filesTrashed, 1);
    assert.equal(trashed.filesDeleted, 0);
    assert.equal(trashed.trashPurged, 0);
    assert.equal(trashed.items[0]?.reason, 'max-age');
    await assert.rejects(files.get(record.id, { principal }));
    const stillThere = await files.get(
      record.id,
      { principal },
      {
        includeTrashed: true,
      },
    );
    assert.equal(stillThere.trashReason, 'retention');
    assert.ok(stillThere.purgeAfter);

    db.prepare(
      'UPDATE filevora_assets SET purge_after = ?, pinned = 1 WHERE id = ?',
    ).run(new Date(Date.now() - 60_000).toISOString(), record.id);
    db.close();
    await stack.files.close();

    // Pins do not block expired-trash purge; retention.enabled=false still purges.
    const off = reopenLocalFiles(dir, stack.emulatorUrl, {
      upload: { chunkBytes: 64 * 1024 },
      processing: { mode: 'sync', spawn: 'never' },
      retention: { enabled: false, maxAgeDays: 1, gracePeriodDays: 7 },
    });
    try {
      const purged = await off.retentionSweep({ dryRun: false }, { principal });
      assert.equal(purged.trashPurged, 1);
      assert.equal(purged.filesDeleted, 1);
      assert.equal(purged.items[0]?.reason, 'trash-expired');
      await assert.rejects(
        off.get(record.id, { principal }, { includeTrashed: true }),
      );
    } finally {
      await off.close();
    }
  } finally {
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('planRetention skips pinned for retention and includes expired trash when disabled', () => {
  const now = Date.now();
  const expired = new Date(now - 60_000).toISOString();
  const pinnedLive = planRetention(
    [
      {
        id: 'pinned',
        bytes: 1,
        pinned: 1,
        created_at: new Date(now - 10 * 86_400_000).toISOString(),
        deleted_at: null,
        grace_until: null,
        trashed_at: null,
        purge_after: null,
        last_touch_at: null,
        original_object_key: 'k',
      },
    ],
    {
      enabled: true,
      maxAgeDays: 1,
      unusedAfterDays: null,
      gracePeriodDays: 7,
    },
    now,
  );
  assert.equal(pinnedLive.length, 0);

  const expiredTrash = planRetention(
    [
      {
        id: 'trashed-pinned',
        bytes: 2,
        pinned: 1,
        created_at: new Date(now - 10 * 86_400_000).toISOString(),
        deleted_at: null,
        grace_until: null,
        trashed_at: new Date(now - 86_400_000).toISOString(),
        purge_after: expired,
        last_touch_at: null,
        original_object_key: 'k',
      },
    ],
    {
      enabled: false,
      maxAgeDays: 1,
      unusedAfterDays: null,
      gracePeriodDays: 7,
    },
    now,
  );
  assert.equal(expiredTrash.length, 1);
  assert.equal(expiredTrash[0]?.reason, 'trash-expired');
  assert.equal(expiredTrash[0]?.pinned, true);
});

test('the orphan sweep keeps objects whose age the store does not report', async () => {
  const now = Date.parse('2026-12-13T12:00:00.000Z');
  const listing = [
    // An upload in flight on a store without LastModified (the S3 emulator).
    { key: 'tenanthash/file_a_part_1.bin', bytes: 4, modifiedAt: null },
    { key: 'tenanthash/file_a_part_2.bin', bytes: 4, modifiedAt: 'garbage' },
    {
      key: 'tenanthash/file_b_v1.webp',
      bytes: 4,
      modifiedAt: '2026-12-13T11:59:00.000Z',
    },
    {
      key: 'tenanthash/file_c_v1.webp',
      bytes: 4,
      modifiedAt: '2026-12-01T00:00:00.000Z',
    },
  ];
  const report = await runCleanup({
    sql: { all: async () => [] } as never,
    storage: { list: async () => listing } as never,
    retention: {
      enabled: false,
      maxAgeDays: null,
      unusedAfterDays: null,
      gracePeriodDays: 0,
      cleanupIntervalMinutes: 60,
    },
    uploadTtlSeconds: 3600,
    dryRun: true,
    nowMs: now,
  });
  // Only the object provably older than the cleanup interval is an orphan.
  assert.deepEqual(
    report.orphans.map((orphan) => orphan.path),
    ['tenanthash/file_c_v1.webp'],
  );
});
