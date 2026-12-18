import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Files } from '../dist/server/index.js';
import {
  createMockGemini,
  openSearchFiles,
  type MockGemini,
} from './search-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };

async function uploadText(
  files: Files,
  filename: string,
  content: string,
  extra: { describe?: boolean } = {},
) {
  const body = new TextEncoder().encode(content);
  const session = await files.createUpload(
    {
      filename,
      mimeType: 'text/csv',
      bytes: body.byteLength,
      describe: extra.describe ?? true,
    },
    { principal },
  );
  await files.writePart(session.id, 1, body, { principal });
  return files.completeUpload(session.id, {}, { principal });
}

function withFiles(
  name: string,
  run: (
    context: {
      dir: string;
      gemini: MockGemini;
      files: Files;
    },
    t: TestContext,
  ) => Promise<void>,
  overrides: Parameters<typeof openSearchFiles>[2] = {},
) {
  return test(name, async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'filevora-search-'));
    const gemini = createMockGemini();
    const opened = await openSearchFiles(dir, gemini, overrides);
    try {
      await run({ dir, gemini, files: opened.files }, t);
    } finally {
      await opened.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

function embeddingRows(dir: string) {
  const db = new DatabaseSync(path.join(dir, 'meta.sqlite'));
  try {
    return db
      .prepare(
        'SELECT asset_id, model, dimensions, source, content_hash, length(embedding) AS bytes FROM filevora_asset_embeddings ORDER BY asset_id',
      )
      .all() as Array<{
      asset_id: string;
      model: string;
      dimensions: number;
      source: string;
      content_hash: string;
      bytes: number;
    }>;
  } finally {
    db.close();
  }
}

export { embeddingRows, principal, uploadText, withFiles };
