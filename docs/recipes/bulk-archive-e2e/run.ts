/**
 * E2E: bulk-tag several files, mint a ZIP archive, stream download.
 */
import { createTestFiles } from 'filevora/testing';
import { Readable } from 'node:stream';

async function drain(stream: Readable): Promise<number> {
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += Buffer.isBuffer(chunk) ? chunk.length : chunk.byteLength;
  }
  return bytes;
}

const harness = await createTestFiles();
const files = harness.files;
const principal = { id: 'recipe-bulk', tenantId: 'tenant-recipe-bulk' };
const ctx = { principal };

try {
  const ids: string[] = [];
  for (const name of ['one.txt', 'two.txt', 'three.txt']) {
    const created = await files.createTextFile(
      { name, text: `hello ${name}` },
      ctx,
    );
    ids.push(created.id);
  }
  const bulk = await files.bulk(
    {
      operation: 'tags',
      fileIds: ids,
      params: { add: [{ tag: 'recipe-pack', category: 'custom' }] },
    },
    ctx,
  );
  if (!('items' in bulk) || bulk.succeeded !== ids.length) {
    throw new Error('bulk tag did not succeed for all files');
  }
  const grant = await files.createArchive(
    { fileIds: ids, filename: 'recipe-pack.zip' },
    ctx,
  );
  const token = grant.url.split('/content/archive/')[1] ?? '';
  const opened = await files.openArchiveStream(token);
  const bytes = await drain(opened.stream);
  if (bytes !== opened.contentLength) {
    throw new Error('archive byte count mismatch');
  }
  process.stdout.write(
    `${JSON.stringify({ ok: true, recipe: 'bulk-archive-e2e', files: ids.length, bytes })}\n`,
  );
} finally {
  await harness.close();
}
