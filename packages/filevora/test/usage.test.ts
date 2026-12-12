import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createUploadClient } from '../dist/client/index.js';
import { createFilesHandler } from '../dist/http/index.js';
import { samplePdf } from '../dist/testing/index.js';
import { startLocalStack } from './local-stack.ts';
import {
  assertUsageReportShape,
  expectRejectsCode,
  PNG,
  uploadPng,
} from './usage-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };
const otherOwner = { id: 'user-b', tenantId: 'tenant-a' };
const otherTenant = { id: 'user-c', tenantId: 'tenant-b' };

test('1 empty tenant: zeros and limit from config or null', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-usage-empty-'));
  const unlimited = await startLocalStack(dir, {
    usage: { cacheTtlSeconds: 0 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const report = await unlimited.files.getUsage({
      principal: { id: 'user-a', tenantId: 'tenant-empty-none' },
    });
    assertUsageReportShape(report);
    assert.equal(report.quota.limitBytes, null);
    assert.equal(report.quota.source, 'none');
    assert.equal(report.quota.usedBytes, 0);
    assert.equal(report.quota.remainingBytes, null);
    assert.equal(report.quota.usedRatio, null);
    assert.equal(report.files.count, 0);
    assert.equal(report.storage.totalBytes, 0);
    assert.equal(report.trash.files, 0);
    assert.equal(report.cached, false);
  } finally {
    await unlimited.files.close();
    await unlimited.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }

  const limitedDir = mkdtempSync(path.join(tmpdir(), 'filevora-usage-cfg-'));
  const limited = await startLocalStack(limitedDir, {
    defaults: { tenantQuotaBytes: 1_000_000 },
    usage: { cacheTtlSeconds: 0 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const report = await limited.files.getUsage(
      { principal: { id: 'user-a', tenantId: 'tenant-empty-cfg' } },
      { fresh: true },
    );
    assert.equal(report.quota.limitBytes, 1_000_000);
    assert.equal(report.quota.source, 'config');
    assert.equal(report.quota.usedBytes, 0);
    assert.equal(report.quota.remainingBytes, 1_000_000);
    assert.equal(report.quota.usedRatio, 0);
  } finally {
    await limited.files.close();
    await limited.closeEmulator();
    rmSync(limitedDir, { recursive: true, force: true });
  }
});

test('2 byType matches list({ type }) after uploads of each type', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-usage-types-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    usage: { cacheTtlSeconds: 0 },
  });
  try {
    const image = await uploadPng(stack.files, principal, {
      filename: 'pic.png',
      preset: 'thumbnail',
    });
    const pdfBytes = await samplePdf();
    const pdfSession = await stack.files.createUpload(
      {
        filename: 'doc.pdf',
        mimeType: 'application/pdf',
        bytes: pdfBytes.byteLength,
        preset: 'pdf-text',
      },
      { principal },
    );
    await stack.files.writePart(pdfSession.id, 1, pdfBytes, { principal });
    await stack.files.completeUpload(pdfSession.id, {}, { principal });
    const noteText = 'hello usage';
    await stack.files.createTextFile(
      { text: noteText, name: 'note.txt' },
      { principal },
    );
    const noteBytes = new TextEncoder().encode(noteText).byteLength;

    const usage = await stack.files.getUsage({ principal }, { fresh: true });
    assertUsageReportShape(usage);
    assert.equal(
      usage.quota.usedBytes,
      image.bytes + pdfBytes.byteLength + noteBytes,
    );
    assert.ok(usage.quota.usedBytes > 0);

    for (const type of ['image', 'document', 'text'] as const) {
      const listed = await stack.files.list(
        { type, limit: 100 },
        { principal },
      );
      assert.equal(
        usage.byType[type].files,
        listed.items.length,
        `byType.${type}.files vs list`,
      );
    }
    assert.equal(usage.byType.image.files, 1);
    // `document` includes PDF and text/plain (same as GET /files?type=document).
    assert.equal(usage.byType.document.files, 2);
    assert.equal(usage.byType.text.files, 1);
    assert.equal(usage.byType.video.files, 0);
    assert.equal(usage.byType.audio.files, 0);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3 versionBytes after processing; not in quota.usedBytes', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-usage-versions-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    defaults: { preset: 'thumbnail' },
  });
  try {
    const record = await uploadPng(stack.files, principal, {
      filename: 'thumb.png',
      preset: 'thumbnail',
    });
    assert.ok(record.variants.some((v) => v.name === 'thumbnail'));
    const usage = await stack.files.getUsage({ principal }, { fresh: true });
    assert.equal(usage.quota.usedBytes, record.bytes);
    assert.ok(usage.storage.versionBytes > 0);
    assert.equal(
      usage.storage.totalBytes,
      usage.storage.originalBytes +
        usage.storage.versionBytes +
        usage.storage.pendingBytes,
    );
    assert.ok(usage.storage.versionBytes !== usage.quota.usedBytes);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('4 pendingBytes count toward quota; abort releases them', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-usage-pending-'));
  const stack = await startLocalStack(dir, {
    defaults: { tenantQuotaBytes: PNG.byteLength },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const session = await stack.files.createUpload(
      {
        filename: 'pending.png',
        mimeType: 'image/png',
        bytes: PNG.byteLength,
      },
      { principal },
    );
    const pending = await stack.files.getUsage({ principal }, { fresh: true });
    assert.equal(pending.storage.pendingBytes, PNG.byteLength);
    assert.equal(pending.quota.usedBytes, PNG.byteLength);

    await expectRejectsCode(
      stack.files.createUpload(
        {
          filename: 'extra.png',
          mimeType: 'image/png',
          bytes: PNG.byteLength,
        },
        { principal },
      ),
      'QUOTA_EXCEEDED',
    );

    await stack.files.abortUpload(session.id, { principal });
    const after = await stack.files.getUsage({ principal }, { fresh: true });
    assert.equal(after.storage.pendingBytes, 0);
    assert.equal(after.quota.usedBytes, 0);

    const ok = await uploadPng(stack.files, principal, {
      filename: 'after-abort.png',
    });
    assert.equal(ok.bytes, PNG.byteLength);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('5 policy tenantQuotaBytes overrides config; null unlimited; source correct', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-usage-policy-'));
  const stack = await startLocalStack(dir, {
    defaults: { tenantQuotaBytes: 1_000_000 },
    usage: { cacheTtlSeconds: 0 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const fromConfig = await stack.files.getUsage(
      { principal },
      { fresh: true },
    );
    assert.equal(fromConfig.quota.source, 'config');
    assert.equal(fromConfig.quota.limitBytes, 1_000_000);

    const fromPolicy = await stack.files.getUsage(
      {
        principal,
        policy: { tenantQuotaBytes: 50_000 },
      },
      { fresh: true },
    );
    assert.equal(fromPolicy.quota.source, 'policy');
    assert.equal(fromPolicy.quota.limitBytes, 50_000);

    const unlimited = await stack.files.getUsage(
      {
        principal,
        policy: { tenantQuotaBytes: null },
      },
      { fresh: true },
    );
    assert.equal(unlimited.quota.source, 'policy');
    assert.equal(unlimited.quota.limitBytes, null);
    assert.equal(unlimited.quota.remainingBytes, null);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('8 owner scope + usage.read.owner deny returns 403', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-usage-owner-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    await uploadPng(stack.files, principal, { filename: 'a.png' });
    await uploadPng(stack.files, otherOwner, { filename: 'b.png' });

    const mine = await stack.files.getUsage(
      { principal },
      { ownerId: principal.id, fresh: true },
    );
    assert.equal(mine.ownerId, principal.id);
    assert.equal(mine.files.count, 1);
    assert.equal(mine.quota.usedBytes, PNG.byteLength);

    const theirs = await stack.files.getUsage(
      { principal },
      { ownerId: otherOwner.id, fresh: true },
    );
    assert.equal(theirs.files.count, 1);

    const withOwnerCap = await stack.files.getUsage(
      {
        principal,
        policy: { ownerQuotaBytes: 10_000 },
      },
      { ownerId: principal.id, fresh: true },
    );
    assert.ok(withOwnerCap.owner);
    assert.equal(withOwnerCap.owner?.source, 'policy');
    assert.equal(withOwnerCap.owner?.limitBytes, 10_000);

    const seen: string[] = [];
    const handler = createFilesHandler({
      files: stack.files,
      authenticate: async () => principal,
      authorize: async ({ operation }) => {
        seen.push(operation);
        if (operation === 'usage.read.owner') return false;
        return true;
      },
      policy: async () => ({}),
    });
    const denied = await handler(
      new Request(
        `http://app.local/usage?ownerId=${encodeURIComponent(otherOwner.id)}`,
      ),
    );
    assert.equal(denied.status, 403);
    assert.ok(seen.includes('usage.read'));
    assert.ok(seen.includes('usage.read.owner'));

    const own = await handler(
      new Request(
        `http://app.local/usage?ownerId=${encodeURIComponent(principal.id)}`,
      ),
    );
    assert.equal(own.status, 200);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('9 usage cache hit, invalidate on mutation, fresh bypass', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-usage-cache-'));
  const stack = await startLocalStack(dir, {
    usage: { cacheTtlSeconds: 60 },
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    await uploadPng(stack.files, principal);
    const first = await stack.files.getUsage({ principal });
    assert.equal(first.cached, false);
    const second = await stack.files.getUsage({ principal });
    assert.equal(second.cached, true);
    assert.equal(second.quota.usedBytes, first.quota.usedBytes);

    await uploadPng(stack.files, principal, { filename: 'two.png' });
    const afterMut = await stack.files.getUsage({ principal });
    assert.equal(afterMut.cached, false);
    assert.equal(afterMut.quota.usedBytes, PNG.byteLength * 2);

    const cachedAgain = await stack.files.getUsage({ principal });
    assert.equal(cachedAgain.cached, true);
    const fresh = await stack.files.getUsage({ principal }, { fresh: true });
    assert.equal(fresh.cached, false);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('10 trash bytes stay in quota; purge drops both', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-usage-trash-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const record = await uploadPng(stack.files, principal);
    await stack.files.trash(record.id, { principal });
    const usage = await stack.files.getUsage({ principal }, { fresh: true });
    assert.equal(usage.trash.files, 1);
    assert.equal(usage.trash.bytes, PNG.byteLength);
    assert.equal(usage.quota.usedBytes, PNG.byteLength);

    await stack.files.purge(record.id, { principal });
    const after = await stack.files.getUsage({ principal }, { fresh: true });
    assert.equal(after.trash.files, 0);
    assert.equal(after.trash.bytes, 0);
    assert.equal(after.quota.usedBytes, 0);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('11 tenant isolation', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-usage-iso-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    await uploadPng(stack.files, principal);
    await uploadPng(stack.files, otherTenant);
    const a = await stack.files.getUsage({ principal }, { fresh: true });
    const b = await stack.files.getUsage(
      { principal: otherTenant },
      { fresh: true },
    );
    assert.equal(a.tenantId, 'tenant-a');
    assert.equal(b.tenantId, 'tenant-b');
    assert.equal(a.quota.usedBytes, PNG.byteLength);
    assert.equal(b.quota.usedBytes, PNG.byteLength);
    assert.equal(a.files.count, 1);
    assert.equal(b.files.count, 1);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('13 client getUsage against handler; React hook exported', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-usage-client-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  const handler = createFilesHandler({
    files: stack.files,
    authenticate: async () => principal,
    authorize: async () => true,
    policy: async () => ({}),
  });
  try {
    await uploadPng(stack.files, principal);
    const client = createUploadClient({
      endpoint: 'http://app.local',
      fetch: (input, init) => handler(new Request(input, init)),
    });
    const usage = await client.getUsage({ fresh: true });
    assertUsageReportShape(usage);
    assert.equal(usage.quota.usedBytes, PNG.byteLength);

    const { useUsage } = await import('../dist/frameworks/react.js');
    assert.equal(typeof useUsage, 'function');
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
