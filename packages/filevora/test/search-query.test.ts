import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createUploadClient } from '../dist/client/index.js';
import { FileSdkError } from '../dist/errors/error.js';
import { createFilesHandler } from '../dist/http/index.js';
import { startLocalStack } from './local-stack.ts';
import { createTestFiles } from '../dist/testing/index.js';
import { createMockGemini, openSearchFiles } from './search-helpers.ts';
import {
  embeddingRows,
  principal,
  uploadText,
  withFiles,
} from './search-suite-helpers.ts';

async function searchError(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof FileSdkError, String(error));
    return error;
  }
  assert.fail('Expected the search to be rejected.');
}

withFiles(
  'upload with describe embeds the description and an Italian query finds it',
  async ({ dir, gemini, files }) => {
    const dog = await uploadText(files, 'dog.txt', 'A dog plays in the park.');
    const cat = await uploadText(files, 'cat.txt', 'A sleepy cat on a sofa.');
    const invoice = await uploadText(
      files,
      'invoice.txt',
      'Invoice 2026-14 with VAT for consulting.',
    );
    const beach = await uploadText(
      files,
      'beach.txt',
      'A beach at sunset with calm sea.',
    );
    assert.equal(dog.description?.status, 'done');

    const rows = embeddingRows(dir);
    assert.equal(rows.length, 4);
    for (const row of rows) {
      assert.equal(row.model, 'gemini-embedding-2');
      assert.equal(row.dimensions, 768);
      assert.equal(row.bytes, 768 * 4);
      assert.equal(row.content_hash.length, 64);
    }
    const documentCalls = gemini.embedCalls.filter(
      (call) => call.task === 'RETRIEVAL_DOCUMENT',
    );
    assert.equal(documentCalls.length, 4);
    assert.ok(documentCalls.every((call) => call.title?.endsWith('.txt')));
    assert.ok(documentCalls.every((call) => call.dimensions === 768));

    const found = await files.semanticSearch(
      { query: 'animali che giocano' },
      { principal },
    );
    const ids = found.items.map((item) => item.file.id).sort();
    assert.deepEqual(ids, [cat.id, dog.id].sort());
    assert.equal(found.items.includes(undefined as never), false);
    assert.ok(!ids.includes(invoice.id) && !ids.includes(beach.id));
    assert.equal(found.nextCursor, null);
    assert.deepEqual(found.meta, {
      model: 'gemini-embedding-2',
      dimensions: 768,
      minScore: 0.65,
      maxResults: 100,
      candidatesScored: 4,
      capped: false,
    });
    for (let i = 0; i < found.items.length; i += 1) {
      const item = found.items[i]!;
      assert.ok(item.score >= 0.65 && item.score <= 1);
      assert.equal(Number.isInteger(Math.round(item.score * 1e6)), true);
      assert.ok(item.file.description, 'results carry the description');
      if (i > 0) assert.ok(item.score <= found.items[i - 1]!.score);
    }
    const queryCalls = gemini.embedCalls.filter(
      (call) => call.task === 'RETRIEVAL_QUERY',
    );
    assert.equal(queryCalls.length, 1);
    assert.equal(queryCalls[0]?.title, undefined);

    const lowered = await files.semanticSearch(
      { query: 'animali che giocano', minScore: 0.4 },
      { principal },
    );
    assert.equal(lowered.items.length, 4, 'a lower minScore admits noise');
    const strict = await files.semanticSearch(
      { query: 'animali che giocano', minScore: 0.99 },
      { principal },
    );
    assert.deepEqual(strict.items, []);
    assert.equal(strict.nextCursor, null);
  },
);

withFiles(
  'pre-filters narrow the candidates in SQL',
  async ({ dir, files }) => {
    const publicDog = await uploadText(files, 'a.txt', 'A dog in the park.');
    const privateCat = await uploadText(files, 'b.txt', 'A cat on a sofa.');
    const db = new DatabaseSync(path.join(dir, 'meta.sqlite'));
    try {
      db.prepare('UPDATE filevora_assets SET visibility = ? WHERE id = ?').run(
        'public',
        publicDog.id,
      );
      db.prepare('UPDATE filevora_assets SET visibility = ? WHERE id = ?').run(
        'private',
        privateCat.id,
      );
    } finally {
      db.close();
    }
    const run = (input: Record<string, unknown>) =>
      files.semanticSearch({ query: 'animals', ...input }, { principal });
    const everyone = await run({});
    assert.equal(everyone.items.length, 2);
    const onlyPublic = await run({ visibility: 'public' });
    assert.deepEqual(
      onlyPublic.items.map((item) => item.file.id),
      [publicDog.id],
    );
    const byTag = await run({ tags: 'cat' });
    assert.deepEqual(
      byTag.items.map((item) => item.file.id),
      [privateCat.id],
    );
    const future = await run({ createdFrom: '2999-01-01' });
    assert.deepEqual(future.items, []);
    const wrongType = await run({ type: 'video' });
    assert.deepEqual(wrongType.items, []);
    const other = await files.semanticSearch(
      { query: 'animals' },
      { principal: { id: 'user-b', tenantId: 'tenant-b' } },
    );
    assert.deepEqual(other.items, [], 'another tenant sees nothing');
  },
);

withFiles(
  'pagination with exact score ties has no duplicates or gaps and embeds the query once',
  async ({ gemini, files }) => {
    const ids: string[] = [];
    for (let i = 0; i < 15; i += 1) {
      const file = await uploadText(files, `d${i}.txt`, 'A dog in the park.');
      ids.push(file.id);
    }
    const noise = await uploadText(files, 'x.txt', 'Invoice with VAT.');
    const seen: string[] = [];
    const scores: number[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await files.semanticSearch(
        { query: 'dogs', limit: 7, ...(cursor ? { cursor } : {}) },
        { principal },
      );
      pages += 1;
      assert.ok(page.items.length <= 7);
      for (const item of page.items) {
        seen.push(item.file.id);
        scores.push(item.score);
      }
      if (page.nextCursor) assert.equal(page.items.length, 7);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    assert.equal(pages, 3);
    assert.equal(seen.length, 15);
    assert.equal(new Set(seen).size, 15, 'no duplicate');
    assert.deepEqual([...seen].sort(), [...ids].sort(), 'no gap');
    assert.ok(!seen.includes(noise.id));
    assert.deepEqual(
      scores,
      [...scores].sort((left, right) => right - left),
    );
    assert.equal(new Set(scores).size, 1, 'identical text gives exact ties');
    assert.deepEqual(
      seen,
      [...seen].sort().reverse(),
      'ties break by asset id descending',
    );
    assert.equal(
      gemini.embedCalls.filter((call) => call.task === 'RETRIEVAL_QUERY')
        .length,
      1,
      'later pages reuse the cached query vector',
    );
  },
);

withFiles(
  'a cursor from a different search is rejected with a talking error',
  async ({ files }) => {
    for (let i = 0; i < 4; i += 1) {
      await uploadText(files, `d${i}.txt`, `A dog number ${i} in the park.`);
    }
    const first = await files.semanticSearch(
      { query: 'dogs', limit: 2 },
      { principal },
    );
    assert.ok(first.nextCursor);
    for (const changed of [
      { query: 'cats' },
      { query: 'dogs', minScore: 0.6 },
      { query: 'dogs', maxResults: 50 },
      { query: 'dogs', visibility: 'public' as const },
    ]) {
      const error = await searchError(
        files.semanticSearch(
          { ...changed, limit: 2, cursor: first.nextCursor as string },
          { principal },
        ),
      );
      assert.equal(error.code, 'SEMANTIC_SEARCH_QUERY_INVALID');
      assert.match(error.message, /cursor does not match/);
    }
    const garbage = await searchError(
      files.semanticSearch({ query: 'dogs', cursor: 'abc' }, { principal }),
    );
    assert.equal(garbage.code, 'SEMANTIC_SEARCH_QUERY_INVALID');
    const ok = await files.semanticSearch(
      { query: 'dogs', limit: 2, cursor: first.nextCursor as string },
      { principal },
    );
    assert.equal(ok.items.length, 2);
  },
);

withFiles(
  'maxResults caps the total across pages and reports capped',
  async ({ files }) => {
    for (let i = 0; i < 9; i += 1) {
      await uploadText(files, `d${i}.txt`, `A dog number ${i} in the park.`);
    }
    const collected: string[] = [];
    let cursor: string | undefined;
    let last: Awaited<ReturnType<typeof files.semanticSearch>> | undefined;
    do {
      last = await files.semanticSearch(
        {
          query: 'dogs',
          maxResults: 5,
          limit: 2,
          ...(cursor ? { cursor } : {}),
        },
        { principal },
      );
      collected.push(...last.items.map((item) => item.file.id));
      cursor = last.nextCursor ?? undefined;
    } while (cursor);
    assert.equal(collected.length, 5);
    assert.equal(new Set(collected).size, 5);
    assert.equal(last?.items.length, 1);
    assert.equal(last?.nextCursor, null);
    assert.equal(last?.meta.capped, true);
    assert.equal(last?.meta.maxResults, 5);

    const bigPage = await files.semanticSearch(
      { query: 'dogs', maxResults: 3, limit: 50 },
      { principal },
    );
    assert.equal(bigPage.items.length, 3, 'limit above maxResults is clamped');
    assert.equal(bigPage.nextCursor, null);
    assert.equal(bigPage.meta.capped, true);

    const exact = await files.semanticSearch(
      { query: 'dogs', maxResults: 9, limit: 50 },
      { principal },
    );
    assert.equal(exact.items.length, 9);
    assert.equal(exact.meta.capped, false, 'nothing was left behind');
  },
);

withFiles(
  'env defaults apply and each request can override them',
  async ({ files }) => {
    for (let i = 0; i < 6; i += 1) {
      await uploadText(files, `d${i}.txt`, `A dog number ${i} in the park.`);
    }
    const defaults = await files.semanticSearch(
      { query: 'dogs' },
      { principal },
    );
    assert.equal(
      defaults.items.length,
      4,
      'FILEVORA_SEMANTIC_SEARCH_MAX_RESULTS = 4',
    );
    assert.equal(defaults.meta.maxResults, 4);
    assert.equal(defaults.meta.minScore, 0.6);
    assert.equal(defaults.meta.capped, true);
    const widened = await files.semanticSearch(
      { query: 'dogs', maxResults: 6, minScore: 0.4 },
      { principal },
    );
    assert.equal(widened.items.length, 6);
    assert.equal(widened.meta.maxResults, 6);
    assert.equal(widened.meta.minScore, 0.4);
  },
  { search: { maxResults: 4, minScore: 0.6 } },
);

withFiles('search input is validated', async ({ files }) => {
  const bad: Array<Record<string, unknown>> = [
    {},
    { query: '   ' },
    { query: 'x'.repeat(2001) },
    { query: 5 },
    { query: 'dogs', minScore: 1.5 },
    { query: 'dogs', minScore: -0.1 },
    { query: 'dogs', maxResults: 0 },
    { query: 'dogs', maxResults: 1001 },
    { query: 'dogs', maxResults: 1.5 },
    { query: 'dogs', limit: 101 },
    { query: 'dogs', cursor: 7 },
    { query: 'dogs', type: 'poster' },
    { query: 'dogs', createdFrom: 'yesterday-ish' },
  ];
  for (const input of bad) {
    const error = await searchError(
      files.semanticSearch(input as never, { principal }),
    );
    assert.equal(
      error.code,
      'SEMANTIC_SEARCH_QUERY_INVALID',
      JSON.stringify(input),
    );
    assert.equal(error.httpStatus, 400);
  }
  const trimmed = await files.semanticSearch(
    { query: '  dogs \n  please  ' },
    { principal },
  );
  assert.deepEqual(trimmed.items, []);
});

withFiles(
  'embedding lifecycle: re-describe, delete, failure, and model change',
  async ({ dir, gemini, files }) => {
    const dog = await uploadText(files, 'dog.txt', 'A dog in the park.');
    const rowBefore = embeddingRows(dir).find((row) => row.asset_id === dog.id);
    assert.ok(rowBefore);

    await files.describeFile(dog.id, { principal });
    const rowAfter = embeddingRows(dir).filter(
      (row) => row.asset_id === dog.id,
    );
    assert.equal(rowAfter.length, 1, 're-describe replaces, never duplicates');
    assert.equal(rowAfter[0]?.content_hash, rowBefore.content_hash);

    const db = new DatabaseSync(path.join(dir, 'meta.sqlite'));
    try {
      db.prepare(
        'UPDATE filevora_asset_embeddings SET dimensions = 512 WHERE asset_id = ?',
      ).run(dog.id);
    } finally {
      db.close();
    }
    const hidden = await files.semanticSearch({ query: 'dogs' }, { principal });
    assert.deepEqual(hidden.items, [], 'rows of another dimension are ignored');
    await files.describeFile(dog.id, { principal });
    const restored = await files.semanticSearch(
      { query: 'dogs' },
      { principal },
    );
    assert.equal(restored.items.length, 1);
    assert.equal(embeddingRows(dir)[0]?.dimensions, 768);

    gemini.embedFailure = { status: 400 };
    const cat = await uploadText(files, 'cat.txt', 'A cat on a sofa.');
    assert.equal(cat.description?.status, 'done', 'description survives');
    assert.equal(cat.processingState === 'failed', false);
    assert.equal(
      embeddingRows(dir).some((row) => row.asset_id === cat.id),
      false,
    );
    gemini.embedFailure = undefined;
    const withoutCat = await files.semanticSearch(
      { query: 'animals' },
      { principal },
    );
    assert.deepEqual(
      withoutCat.items.map((item) => item.file.id),
      [dog.id],
      'an asset whose embedding failed is left out of search',
    );
    await files.describeFile(cat.id, { principal });
    const both = await files.semanticSearch(
      { query: 'animals' },
      { principal },
    );
    assert.equal(both.items.length, 2);

    await files.delete(dog.id, { principal });
    assert.equal(
      embeddingRows(dir).some((row) => row.asset_id === dog.id),
      false,
      'delete removes the embedding',
    );
    const afterDelete = await files.semanticSearch(
      { query: 'animals' },
      { principal },
    );
    assert.deepEqual(
      afterDelete.items.map((item) => item.file.id),
      [cat.id],
    );
  },
);

withFiles(
  're-describing a ready image updates its embedding',
  async ({ dir, gemini, files }) => {
    const { samplePng } = await import('../dist/testing/index.js');
    const png = samplePng();
    const session = await files.createUpload(
      { filename: 'hill.png', mimeType: 'image/png', bytes: png.byteLength },
      { principal },
    );
    await files.writePart(session.id, 1, png, { principal });
    const image = await files.completeUpload(session.id, {}, { principal });
    assert.equal(image.processingState, 'ready');
    assert.equal(embeddingRows(dir).length, 1, 'default describe embeds');
    const calls = gemini.describeCalls.length;
    await files.describeFile(image.id, { principal });
    assert.ok(gemini.describeCalls.length > calls, 'the describe job re-ran');
    assert.equal(embeddingRows(dir).length, 1);
  },
);

test('a model change leaves old rows unreachable until describe runs again', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-search-model-'));
  const gemini = createMockGemini();
  const first = await openSearchFiles(dir, gemini);
  try {
    const dog = await uploadText(first.files, 'dog.txt', 'A dog in the park.');
    await first.closeFiles();
    const reopened = await first.reopen({
      search: { embeddingDimensions: 256 },
    });
    const second = { files: reopened };
    try {
      const none = await second.files.semanticSearch(
        { query: 'dogs' },
        { principal },
      );
      assert.deepEqual(none.items, []);
      assert.equal(none.meta.dimensions, 256);
      await second.files.describeFile(dog.id, { principal });
      const rows = embeddingRows(dir);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.dimensions, 256);
      const back = await second.files.semanticSearch(
        { query: 'dogs' },
        { principal },
      );
      assert.equal(back.items.length, 1);
      assert.equal(
        gemini.embedCalls.at(-1)?.dimensions,
        256,
        'outputDimensionality follows the config',
      );
    } finally {
      await reopened.close();
    }
  } finally {
    await first.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('search talking errors: missing key and embedding outage', async () => {
  const noKey = await createTestFiles();
  try {
    const error = await searchError(
      noKey.files.semanticSearch(
        { query: 'dogs' },
        { principal: noKey.principal },
      ),
    );
    assert.equal(error.code, 'DESCRIPTION_NOT_CONFIGURED');
    assert.equal(error.httpStatus, 422);
  } finally {
    await noKey.close();
  }

  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-search-errors-'));
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
  });
  try {
    const error = await searchError(
      stack.files.semanticSearch({ query: 'dogs' }, { principal }),
    );
    assert.equal(error.code, 'DESCRIPTION_NOT_CONFIGURED');
    assert.equal(error.httpStatus, 422);
    assert.match(error.message, /FILEVORA_GEMINI_API_KEY/);
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
  }

  for (const status of [429, 500]) {
    const gemini = createMockGemini();
    gemini.embedFailure = { status };
    const opened = await openSearchFiles(
      path.join(dir, `outage-${status}`),
      gemini,
    );
    try {
      const error = await searchError(
        opened.files.semanticSearch({ query: 'dogs' }, { principal }),
      );
      assert.equal(error.code, 'EMBEDDING_UNAVAILABLE');
      assert.equal(error.httpStatus, 503);
      assert.equal(error.retryable, true);
      assert.equal(error.message.includes('test-key'), false, 'key redacted');
    } finally {
      await opened.close();
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

withFiles(
  'POST /files/semantic-search works over HTTP and through the client',
  async ({ files }) => {
    await uploadText(files, 'dog.txt', 'A dog in the park.');
    await uploadText(files, 'invoice.txt', 'Invoice with VAT.');
    const handler = createFilesHandler({
      files,
      async authenticate() {
        return principal;
      },
      async authorize() {
        return true;
      },
      async policy() {
        return {};
      },
    });
    const response = await handler(
      new Request('http://app.local/files/semantic-search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'cani', limit: 5 }),
      }),
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      items: Array<{ score: number; file: { originalName: string } }>;
      nextCursor: string | null;
      meta: { capped: boolean };
    };
    assert.deepEqual(
      body.items.map((item) => item.file.originalName),
      ['dog.txt'],
    );
    assert.equal(body.nextCursor, null);

    const invalid = await handler(
      new Request('http://app.local/files/semantic-search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '' }),
      }),
    );
    assert.equal(invalid.status, 400);
    const problem = (await invalid.json()) as { error?: { code?: string } };
    assert.equal(
      JSON.stringify(problem).includes('SEMANTIC_SEARCH_QUERY_INVALID'),
      true,
    );

    const wrongMethod = await handler(
      new Request('http://app.local/files/semantic-search', { method: 'GET' }),
    );
    assert.notEqual(wrongMethod.status, 200);

    const sent: Array<{ url: string; init: RequestInit | undefined }> = [];
    const client = createUploadClient({
      endpoint: 'http://app.local',
      fetch: async (url, init) => {
        sent.push({ url: String(url), init });
        return handler(new Request(String(url), init));
      },
    });
    const viaClient = await client.semanticSearch('cani');
    assert.equal(viaClient.items.length, 1);
    assert.equal(sent[0]?.url, 'http://app.local/files/semantic-search');
    assert.equal(sent[0]?.init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(sent[0]?.init?.body)), {
      query: 'cani',
    });
    const withOptions = await client.semanticSearch({
      query: 'cani',
      minScore: 0.4,
      maxResults: 10,
    });
    assert.equal(withOptions.meta.minScore, 0.4);
    assert.equal(withOptions.meta.maxResults, 10);
  },
);
