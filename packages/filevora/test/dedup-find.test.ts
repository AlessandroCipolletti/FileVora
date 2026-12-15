import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFilesHandler } from '../dist/http/index.js';
import type { Files } from '../dist/server/index.js';
import type { Principal } from '../dist/types/index.js';
import { PNG, uploadPng, expectRejectsCode } from './trash-helpers.ts';
import { startLocalStack } from './local-stack.ts';

const ownerA: Principal = { id: 'user-a', tenantId: 'tenant-a' };
const ownerB: Principal = { id: 'user-b', tenantId: 'tenant-a' };

async function openService(
  dedup: { mode?: 'off' | 'share' | 'return-existing' } = {},
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-dedup-find-'));
  const stack = await startLocalStack(dir, {
    dedup: { mode: dedup.mode ?? 'off', scope: 'owner', instantUpload: false },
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

test('findDuplicates returns only other live files', async () => {
  const opened = await openService({ mode: 'off' });
  try {
    const first = await uploadPng(opened.files, ownerA, { filename: 'a.png' });
    const second = await uploadPng(opened.files, ownerA, { filename: 'b.png' });
    const third = await uploadPng(opened.files, ownerA, { filename: 'c.png' });
    await opened.files.trash(third.id, { principal: ownerA });
    const dupes = await opened.files.findDuplicates(first.id, {
      principal: ownerA,
    });
    assert.equal(dupes.length, 1);
    assert.equal(dupes[0]?.id, second.id);
  } finally {
    await closeService(opened);
  }
});

test('findDuplicates omits files the caller cannot read', async () => {
  const opened = await openService({ mode: 'off' });
  try {
    const first = await uploadPng(opened.files, ownerA);
    const other = await uploadPng(opened.files, ownerB, { filename: 'b.png' });
    const dupes = await opened.files.findDuplicates(first.id, {
      principal: ownerA,
      authorize: async ({ operation, fileId }) =>
        operation === 'file.read' && fileId === first.id,
    });
    assert.equal(
      dupes.some((file) => file.id === other.id),
      false,
    );
  } finally {
    await closeService(opened);
  }
});

test('list checksum filter and rejects a bad digest', async () => {
  const opened = await openService({ mode: 'off' });
  try {
    const first = await uploadPng(opened.files, ownerA);
    await uploadPng(opened.files, ownerA, { filename: 'b.png' });
    assert.ok(first.checksum);
    const page = await opened.files.list(
      { checksum: first.checksum, limit: 50 },
      { principal: ownerA },
    );
    assert.ok(page.items.length >= 2);
    assert.ok(page.items.every((file) => file.checksum === first.checksum));
    await expectRejectsCode(
      opened.files.list({ checksum: 'not-a-digest' }, { principal: ownerA }),
      'LIST_QUERY_INVALID',
    );
  } finally {
    await closeService(opened);
  }
});

test('duplicateReport savedBytes and cursor pagination', async () => {
  const opened = await openService({ mode: 'off' });
  try {
    await uploadPng(opened.files, ownerA, { filename: 'g1a.png' });
    await uploadPng(opened.files, ownerA, { filename: 'g1b.png' });
    await uploadPng(opened.files, ownerA, { filename: 'g1c.png' });
    const alt = Buffer.from(PNG);
    const flip = alt.length - 2;
    alt[flip] = (alt[flip] ?? 0) ^ 0xff;
    for (const filename of ['alt-a.png', 'alt-b.png']) {
      const session = await opened.files.createUpload(
        {
          filename,
          mimeType: 'image/png',
          bytes: alt.byteLength,
        },
        { principal: ownerA },
      );
      await opened.files.writePart(session.id, 1, alt, { principal: ownerA });
      await opened.files.completeUpload(session.id, {}, { principal: ownerA });
    }

    const full = await opened.files.duplicateReport(
      { principal: ownerA },
      { limit: 10 },
    );
    assert.equal(full.items.length, 2);
    const triple = full.items.find((group) => group.fileCount === 3);
    if (!triple) assert.fail('expected a duplicate group with fileCount 3');
    assert.equal(triple.savedBytes, triple.logicalBytes - triple.bytes);
    assert.equal(triple.savedBytes, triple.bytes * 2);
    assert.ok(full.items.some((group) => group.fileCount === 2));

    const page1 = await opened.files.duplicateReport(
      { principal: ownerA },
      { limit: 1 },
    );
    assert.equal(page1.items.length, 1);
    assert.ok(page1.nextCursor);
    const page2 = await opened.files.duplicateReport(
      { principal: ownerA },
      { limit: 1, cursor: page1.nextCursor ?? undefined },
    );
    assert.equal(page2.items.length, 1);
    assert.notEqual(page1.items[0]?.checksum, page2.items[0]?.checksum);
  } finally {
    await closeService(opened);
  }
});

test('duplicate discovery works when dedup.mode is off', async () => {
  const opened = await openService({ mode: 'off' });
  try {
    const a = await uploadPng(opened.files, ownerA);
    await uploadPng(opened.files, ownerA, { filename: 'dup.png' });
    const dupes = await opened.files.findDuplicates(a.id, {
      principal: ownerA,
    });
    assert.equal(dupes.length, 1);
  } finally {
    await closeService(opened);
  }
});

test('GET /files/duplicates hits duplicateReport, not get', async () => {
  const opened = await openService();
  try {
    const seen: string[] = [];
    const files = new Proxy(opened.files, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (
          typeof prop === 'string' &&
          ['get', 'duplicateReport', 'findDuplicates'].includes(prop) &&
          typeof value === 'function'
        ) {
          return (...args: unknown[]) => {
            seen.push(prop);
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const handler = createFilesHandler({
      files,
      authenticate: async () => ownerA,
      authorize: async () => true,
      policy: async () => ({}),
    });
    seen.length = 0;
    const response = await handler(
      new Request('http://localhost/files/duplicates'),
    );
    assert.equal(response.status, 200);
    assert.deepEqual(seen, ['duplicateReport']);
    assert.equal(seen.includes('get'), false);

    const first = await uploadPng(opened.files, ownerA);
    seen.length = 0;
    await handler(new Request(`http://localhost/files/${first.id}/duplicates`));
    assert.deepEqual(seen, ['findDuplicates']);
  } finally {
    await closeService(opened);
  }
});
