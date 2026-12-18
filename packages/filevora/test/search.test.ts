import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConfig } from '../dist/config/load.js';
import { FileSdkError } from '../dist/errors/error.js';
import { hostStatements } from '../dist/metadata/host-schema.js';
import { TEST_REDIS_URL } from './local-stack.ts';
import {
  decodeSearchCursor,
  encodeSearchCursor,
  queryFingerprint,
  scoreToMicros,
} from '../dist/search/cursor.js';
import {
  buildCanonicalEmbeddingText,
  embedDocument,
  embedText,
  normalizeToFloat32Bytes,
  toFloat32,
} from '../dist/search/embed.js';
import { QueryVectorCache } from '../dist/search/query-cache.js';
import { dot } from '../dist/search/rank.js';
import { DIMENSIONS, mockEmbeddingValues } from './search-helpers.ts';

test('normalizeToFloat32Bytes returns a unit little-endian vector and rejects bad input', () => {
  const bytes = normalizeToFloat32Bytes([3, 4, 0, 0], 4);
  assert.equal(bytes.byteLength, 16);
  const view = new DataView(bytes.buffer);
  assert.ok(Math.abs(view.getFloat32(0, true) - 0.6) < 1e-6);
  assert.ok(Math.abs(view.getFloat32(4, true) - 0.8) < 1e-6);
  const decoded = toFloat32(bytes);
  assert.ok(Math.abs(dot(decoded, decoded, 4) - 1) < 1e-6);
  const shifted = new Uint8Array(bytes.byteLength + 1);
  shifted.set(bytes, 1);
  assert.deepEqual(
    [...toFloat32(shifted.subarray(1))],
    [...toFloat32(bytes)],
    'a misaligned view is copied',
  );
  for (const values of [
    [1, 2, 3],
    [1, 2, 3, Number.NaN],
    [0, 0, 0, 0],
  ]) {
    assert.throws(
      () => normalizeToFloat32Bytes(values, 4),
      (error: unknown) =>
        error instanceof FileSdkError && error.code === 'EMBEDDING_UNAVAILABLE',
    );
  }
});

test('embedText surfaces Google errors and only retries 429 and 5xx', async () => {
  // Assembled at runtime so secret scanners do not flag this fake key.
  const apiKey = ['AIza', 'SyTestKeyThatMustNeverLeak0123456789'].join('');
  const cases = [
    {
      status: 400,
      body: {
        error: {
          code: 400,
          message: `API key not valid. Please pass a valid API key. ${apiKey}`,
          status: 'INVALID_ARGUMENT',
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
              reason: 'API_KEY_INVALID',
            },
          ],
        },
      },
      retryable: false,
      calls: 1,
      hint: /FILEVORA_GEMINI_API_KEY/,
    },
    {
      status: 402,
      body: {
        error: {
          code: 402,
          message: 'Your prepayment credits are depleted.',
          status: 'PAYMENT_REQUIRED',
        },
      },
      retryable: false,
      calls: 1,
      hint: /billing/i,
    },
    {
      status: 429,
      body: {
        error: {
          code: 429,
          message: 'Resource has been exhausted (e.g. check quota).',
          status: 'RESOURCE_EXHAUSTED',
        },
      },
      retryable: true,
      calls: 3,
      hint: /Retry with backoff/,
    },
  ];
  for (const entry of cases) {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return new Response(JSON.stringify(entry.body), {
        status: entry.status,
        headers: { 'content-type': 'application/json' },
      });
    };
    let caught: unknown;
    try {
      await embedText(
        {
          apiKey,
          embeddingModel: 'gemini-embedding-2',
          embeddingDimensions: DIMENSIONS,
          retryDelayMs: 0,
          fetchImpl,
        },
        { text: 'dogs', task: 'RETRIEVAL_QUERY' },
      );
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof FileSdkError, String(caught));
    assert.equal(caught.code, 'EMBEDDING_UNAVAILABLE');
    assert.equal(
      caught.retryable,
      entry.retryable,
      `retryable ${entry.status}`,
    );
    assert.equal(requests.length, entry.calls, `attempts ${entry.status}`);
    assert.match(
      caught.message,
      new RegExp(`${entry.status} ${entry.body.error.status}`),
    );
    assert.match(caught.message, entry.hint);
    assert.equal(caught.context?.geminiHttpStatus, entry.status);
    assert.equal(caught.context?.geminiStatus, entry.body.error.status);
    assert.match(
      String(caught.context?.geminiMessage),
      new RegExp(entry.body.error.message.slice(0, 12)),
    );
    const serialized = JSON.stringify(caught.toJSON()) + caught.message;
    assert.equal(serialized.includes(apiKey), false, 'key never leaks');
    assert.equal(serialized.includes('generativelanguage'), false, 'no URL');
    assert.equal(requests[0]?.url.includes(apiKey), false);
  }
});

test('embedText sends the documented gemini-embedding-2 request', async () => {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    requests.push({
      url: String(input),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return new Response(
      JSON.stringify({ embedding: { values: mockEmbeddingValues('x') } }),
      { status: 200 },
    );
  };
  for (const embeddingModel of [
    'gemini-embedding-2',
    'models/gemini-embedding-2',
  ]) {
    requests.length = 0;
    await embedText(
      {
        apiKey: 'k',
        embeddingModel,
        embeddingDimensions: DIMENSIONS,
        retryDelayMs: 0,
        fetchImpl,
      },
      { text: 'A dog.', task: 'RETRIEVAL_DOCUMENT', title: 'dog.txt' },
    );
    assert.equal(
      requests[0]?.url,
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:embedContent',
    );
    assert.deepEqual(requests[0]?.body, {
      model: 'models/gemini-embedding-2',
      content: { parts: [{ text: 'title: dog.txt | text: A dog.' }] },
      output_dimensionality: DIMENSIONS,
    });
  }
});

test('a file and its description go in one request as two parts', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(
      JSON.stringify({ embedding: { values: mockEmbeddingValues('x') } }),
      { status: 200 },
    );
  };
  const config = {
    apiKey: 'k',
    embeddingModel: 'gemini-embedding-2',
    embeddingDimensions: DIMENSIONS,
    retryDelayMs: 0,
    fetchImpl,
  };
  const result = await embedDocument(config, {
    text: 'A dog on a beach.',
    title: 'dog.jpg',
    file: { bytes: new Uint8Array([1, 2, 3]), mime: 'image/jpeg' },
  });
  assert.equal(result.source, 'file+description');
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], {
    model: 'models/gemini-embedding-2',
    content: {
      parts: [
        { text: 'A dog on a beach.' },
        { inline_data: { mime_type: 'image/jpeg', data: 'AQID' } },
      ],
    },
    output_dimensionality: DIMENSIONS,
  });
  assert.equal('taskType' in requests[0]!, false);
});

test('embedDocument falls back to the description when Google rejects the file', async () => {
  const requests: Array<{ parts: number }> = [];
  const logs: string[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as {
      content: { parts: unknown[] };
    };
    requests.push({ parts: body.content.parts.length });
    if (body.content.parts.length > 1) {
      return new Response(
        JSON.stringify({
          error: {
            code: 400,
            status: 'INVALID_ARGUMENT',
            message: 'bad media',
          },
        }),
        { status: 400 },
      );
    }
    return new Response(
      JSON.stringify({ embedding: { values: mockEmbeddingValues('x') } }),
      { status: 200 },
    );
  };
  const result = await embedDocument(
    {
      apiKey: 'k',
      embeddingModel: 'gemini-embedding-2',
      embeddingDimensions: DIMENSIONS,
      retryDelayMs: 0,
      fetchImpl,
    },
    {
      text: 'A clip.',
      file: { bytes: new Uint8Array([1]), mime: 'video/mp4' },
    },
    (message) => logs.push(message),
  );
  assert.equal(result.source, 'description');
  assert.deepEqual(requests, [{ parts: 2 }, { parts: 1 }]);
  assert.match(logs[0] ?? '', /rejected the video\/mp4 file/);
});

test('dot matches a plain loop for any length', () => {
  for (const length of [1, 3, 4, 7, 768]) {
    const left = Float32Array.from({ length }, (_, i) => Math.sin(i + 1));
    const right = Float32Array.from({ length }, (_, i) => Math.cos(i * 2));
    let expected = 0;
    for (let i = 0; i < length; i += 1) expected += left[i]! * right[i]!;
    assert.ok(Math.abs(dot(left, right, length) - expected) < 1e-4);
  }
});

test('canonical embedding text is deterministic and ignores tag order', () => {
  const base = {
    assetType: 'image',
    mime: 'image/png',
    originalName: ' dog.png ',
    descriptionShort: 'A dog.',
    descriptionLong: 'A dog plays on a beach.',
  };
  const one = buildCanonicalEmbeddingText({
    ...base,
    tags: [
      { category: 'subject', tag: 'dog' },
      { category: 'emotion', tag: 'joyful' },
      { category: 'subject', tag: 'beach' },
    ],
  });
  const two = buildCanonicalEmbeddingText({
    ...base,
    tags: [
      { category: 'subject', tag: 'beach' },
      { category: 'subject', tag: 'dog' },
      { category: 'emotion', tag: 'joyful' },
    ],
  });
  assert.deepEqual(one, two);
  assert.equal(one.title, 'dog.png');
  assert.match(one.text, /Tags: emotion: joyful; subject: beach, dog/);
  assert.equal(one.contentHash.length, 64);
});

test('the query vector cache evicts by size and by age', () => {
  let now = 1_000;
  const cache = new QueryVectorCache({
    maxEntries: 2,
    ttlMs: 100,
    now: () => now,
  });
  const vector = new Uint8Array([1]);
  cache.set('a', vector);
  cache.set('b', vector);
  assert.ok(cache.get('a'));
  cache.set('c', vector);
  assert.equal(cache.get('b'), undefined, 'least recently used goes first');
  assert.ok(cache.get('a'));
  now += 101;
  assert.equal(cache.get('a'), undefined, 'expired entries are dropped');
  assert.equal(QueryVectorCache.key('m', 768, 'q'), 'm:768:q');
});

test('search cursors round-trip and reject a different query or tampering', () => {
  const qh = queryFingerprint({ query: 'dogs', minScore: 500_000 });
  const cursor = encodeSearchCursor({ v: 1, s: 683_000, id: 'f_1', n: 7, qh });
  assert.deepEqual(decodeSearchCursor(cursor, qh), {
    v: 1,
    s: 683_000,
    id: 'f_1',
    n: 7,
    qh,
  });
  assert.equal(
    queryFingerprint({ minScore: 500_000, query: 'dogs' }),
    qh,
    'key order does not matter',
  );
  const other = queryFingerprint({ query: 'cats', minScore: 500_000 });
  for (const bad of [cursor, 'not-a-cursor', '', 'e30']) {
    assert.throws(
      () => decodeSearchCursor(bad, other),
      (error: unknown) =>
        error instanceof FileSdkError &&
        error.code === 'SEMANTIC_SEARCH_QUERY_INVALID',
    );
  }
  assert.equal(scoreToMicros(0.6830004), 683_000);
  assert.equal(scoreToMicros(2), 1_000_000);
});

test('embedText sends the documented request and never puts the key in the body', async () => {
  const requests: Array<{ url: string; headers: unknown; body: string }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    requests.push({
      url: String(input),
      headers: init?.headers ?? {},
      body: String(init?.body),
    });
    return new Response(
      JSON.stringify({ embedding: { values: [3, 4, 0, 0] } }),
      { status: 200 },
    );
  };
  const config = {
    apiKey: 'secret-key',
    embeddingModel: 'gemini-embedding-2',
    embeddingDimensions: 4,
    retryDelayMs: 0,
    fetchImpl,
  };
  await embedText(config, {
    text: 'A dog.',
    task: 'RETRIEVAL_DOCUMENT',
    title: 'dog.png',
  });
  await embedText(config, { text: 'cani', task: 'RETRIEVAL_QUERY' });
  await embedText(
    { ...config, embeddingModel: 'gemini-embedding-2' },
    { text: 'cani', task: 'RETRIEVAL_QUERY' },
  );
  const documentBody = JSON.parse(requests[0]!.body);
  assert.match(requests[0]!.url, /models\/gemini-embedding-2:embedContent$/);
  assert.equal('taskType' in documentBody, false);
  assert.equal('title' in documentBody, false);
  assert.equal(documentBody.output_dimensionality, 4);
  assert.equal(documentBody.model, 'models/gemini-embedding-2');
  assert.equal(
    documentBody.content.parts[0].text,
    'title: dog.png | text: A dog.',
  );
  const queryBody = JSON.parse(requests[1]!.body);
  assert.equal(
    queryBody.content.parts[0].text,
    'task: search result | query: cani',
  );
  for (const request of requests) {
    assert.equal(request.body.includes('secret-key'), false);
    assert.deepEqual(request.headers, {
      'content-type': 'application/json',
      'x-goog-api-key': 'secret-key',
    });
  }
});

test('the schema, config and env defaults expose the search settings', () => {
  for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
    const sql = hostStatements(dialect).join('\n');
    assert.match(sql, /filevora_asset_embeddings/);
    assert.match(sql, /filevora_asset_embeddings_scope/);
  }
  assert.match(
    hostStatements('postgres').join('\n'),
    /embedding BYTEA NOT NULL/,
  );
  const ready = {
    database: { url: 'sqlite://./meta.sqlite' },
    queue: { redisUrl: TEST_REDIS_URL },
    storage: {
      s3: { bucket: 'filevora-test' },
    },
  };
  const defaults = resolveConfig(ready, {});
  assert.equal(defaults.search.embeddingModel, 'gemini-embedding-2');
  assert.equal(defaults.search.embeddingDimensions, 768);
  assert.equal(defaults.search.minScore, 0.65);
  assert.equal(defaults.search.maxResults, 100);
  const tuned = resolveConfig(ready, {
    FILEVORA_EMBEDDING_MODEL: 'gemini-embedding-2',
    FILEVORA_EMBEDDING_DIMENSIONS: '1536',
    FILEVORA_SEMANTIC_SEARCH_MIN_SCORE: '0.62',
    FILEVORA_SEMANTIC_SEARCH_MAX_RESULTS: '40',
  });
  assert.equal(tuned.search.embeddingModel, 'gemini-embedding-2');
  assert.equal(tuned.search.embeddingDimensions, 1536);
  assert.equal(tuned.search.minScore, 0.62);
  assert.equal(tuned.search.maxResults, 40);
  for (const env of [
    { FILEVORA_SEMANTIC_SEARCH_MIN_SCORE: '1.5' },
    { FILEVORA_SEMANTIC_SEARCH_MAX_RESULTS: '5000' },
    { FILEVORA_EMBEDDING_DIMENSIONS: '16' },
  ]) {
    assert.throws(() => resolveConfig(ready, env));
  }
});
