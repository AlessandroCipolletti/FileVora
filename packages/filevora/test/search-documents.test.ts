import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveConfig } from '../dist/config/load.js';
import { MCP_TOOL_SPECS } from '../dist/mcp/catalog.js';
import { handleMcpMessage } from '../dist/mcp/stdio.js';
import { createFiles, type Files } from '../dist/server/index.js';
import { startLocalStack, TEST_REDIS_URL } from './local-stack.ts';
import { schemaIssues } from './mcp-helpers.ts';
import { toFloat32 } from '../dist/search/embed.js';
import {
  EMBED_FILE_LIMITS,
  convertAudioToMp3,
  prepareEmbeddingFile,
} from '../dist/search/embed-file.js';
import { dot, rankEmbeddings } from '../dist/search/rank.js';
import { parseListQuery } from '../dist/server/list-query.js';
import {
  DIMENSIONS,
  createMockGemini,
  mockEmbeddingValues,
  openSearchFiles,
} from './search-helpers.ts';
import {
  embeddingRows,
  principal,
  uploadText,
  withFiles,
} from './search-suite-helpers.ts';

test('the MCP semantic_search_files tool is listed and runs live', async () => {
  // 1.6.0: the tenant comes from the server identity, the config from the
  // server (never tenantId / env arguments).
  const identity = {
    principal: { id: 'mcp', tenantId: 'tenant-a' },
    source: 'stdio-config' as const,
  };
  const listed = await handleMcpMessage(
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { runtime: { scopes: ['read'], identity } },
  );
  const tools = (listed?.result as { tools: Array<{ name: string }> }).tools;
  assert.ok(tools.some((tool) => tool.name === 'semantic_search_files'));

  const call = async (
    runtime: NonNullable<Parameters<typeof handleMcpMessage>[1]>['runtime'],
    args: Record<string, unknown>,
  ) => {
    const reply = await handleMcpMessage(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'semantic_search_files', arguments: args },
      },
      { runtime },
    );
    return reply?.result as {
      content: Array<{ text: string }>;
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    };
  };
  const noTenant = await call({ scopes: ['read'] }, { query: 'dogs' });
  assert.equal(noTenant.isError, true);
  assert.match(noTenant.content[0]?.text ?? '', /^MCP_IDENTITY_REQUIRED:/);
  const removed = await call(
    { scopes: ['read'], identity },
    { tenantId: 'tenant-b', query: 'dogs' },
  );
  assert.equal(removed.isError, true);
  assert.match(removed.content[0]?.text ?? '', /tenantId is not accepted/);
  assert.ok(!(removed.content[0]?.text ?? '').includes('tenant-b'));
  const incomplete = await call(
    { scopes: ['read'], identity, config: null },
    { query: 'dogs' },
  );
  assert.match(incomplete.content[0]?.text ?? '', /INVALID_CONFIG/);

  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-search-mcp-'));
  const gemini = createMockGemini();
  const opened = await openSearchFiles(dir, gemini);
  const realFetch = globalThis.fetch;
  let keylessFiles: Files | undefined;
  try {
    await uploadText(opened.files, 'dog.txt', 'A dog in the park.');
    await uploadText(opened.files, 'invoice.txt', 'Invoice with VAT.');
    // A server whose config has no Gemini key.
    keylessFiles = createFiles(
      {},
      {
        FILEVORA_DATABASE_URL: `sqlite://${path.join(dir, 'keyless.sqlite')}`,
        FILEVORA_S3_BUCKET: 'filevora-test',
        REDIS_URL: TEST_REDIS_URL,
        FILEVORA_ENV: 'test',
        FILEVORA_PROCESSING_MODE: 'sync',
      },
    );
    const keyless = await call(
      {
        scopes: ['read'],
        identity,
        config: keylessFiles.config,
        files: keylessFiles,
      },
      { query: 'dogs' },
    );
    assert.match(keyless.content[0]?.text ?? '', /DESCRIPTION_NOT_CONFIGURED/);
    globalThis.fetch = gemini.fetchImpl;
    const live = await call(
      {
        scopes: ['read'],
        identity,
        config: opened.files.config,
        files: opened.files,
      },
      { query: 'cani' },
    );
    assert.equal(live.isError, undefined, live.content[0]?.text);
    // 1.6.0: projected files in structuredContent; the text is a fixed
    // summary that never carries a file name.
    const page = live.structuredContent as {
      items: Array<{ file: { name: string } }>;
    };
    assert.deepEqual(
      page.items.map((item) => item.file.name),
      ['dog.txt'],
    );
    assert.ok(!(live.content[0]?.text ?? '').includes('dog'));
    // D16: the total across pages is capped by mcp.maxResults (default 50)
    // as well as the page size, also when the argument asks for more.
    assert.equal(
      (live.structuredContent as { meta: { maxResults: number } }).meta
        .maxResults,
      Math.min(opened.files.config.search.maxResults, 50),
    );
    const asked = await call(
      {
        scopes: ['read'],
        identity,
        config: opened.files.config,
        files: opened.files,
      },
      { query: 'cani', maxResults: 1000, limit: 100 },
    );
    assert.equal(asked.isError, undefined, asked.content[0]?.text);
    assert.deepEqual(
      (
        asked.structuredContent as {
          meta: { maxResults: number; limit: number };
        }
      ).meta.maxResults,
      50,
    );
    assert.equal(
      (asked.structuredContent as { meta: { limit: number } }).meta.limit,
      50,
    );
    const searchSpec = MCP_TOOL_SPECS.find(
      (item) => item.name === 'semantic_search_files',
    )!;
    assert.deepEqual(
      await schemaIssues(searchSpec.outputSchema!, live.structuredContent),
      [],
    );
    // Another server tenant sees none of tenant-a's files.
    const otherTenant = await call(
      {
        scopes: ['read'],
        identity: {
          ...identity,
          principal: { id: 'mcp', tenantId: 'tenant-b' },
        },
        config: opened.files.config,
        files: opened.files,
      },
      { query: 'cani' },
    );
    assert.equal(otherTenant.isError, undefined, otherTenant.content[0]?.text);
    assert.deepEqual(
      (otherTenant.structuredContent as { items: unknown[] }).items,
      [],
    );
  } finally {
    globalThis.fetch = realFetch;
    await keylessFiles?.close();
    await opened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mock embedding vectors have the documented shape', () => {
  const dog = mockEmbeddingValues('A dog in the park.');
  const query = mockEmbeddingValues('cani');
  const invoice = mockEmbeddingValues('Invoice with VAT.');
  assert.equal(dog.length, DIMENSIONS);
  const unit = (values: number[]) => {
    const norm = Math.sqrt(values.reduce((sum, v) => sum + v * v, 0));
    return Float32Array.from(values.map((v) => v / norm));
  };
  const same = dot(unit(dog), unit(query), DIMENSIONS);
  const other = dot(unit(invoice), unit(query), DIMENSIONS);
  assert.ok(same > 0.6 && same < 0.75, String(same));
  assert.ok(other > 0.4 && other < 0.55, String(other));
});

withFiles(
  'chunked scanning ranks the same as one pass',
  async ({ dir, files }) => {
    for (let i = 0; i < 9; i += 1) {
      await uploadText(files, `d${i}.txt`, `A dog number ${i} in the park.`);
    }
    await uploadText(files, 'x.txt', 'Invoice with VAT.');
    const sql = await (
      files as unknown as {
        db(): Promise<Parameters<typeof rankEmbeddings>[0]['sql']>;
      }
    ).db();
    const { embedText } = await import('../dist/search/embed.js');
    const bytes = await embedText(
      {
        apiKey: 'test-key',
        embeddingModel: 'gemini-embedding-2',
        embeddingDimensions: 768,
        retryDelayMs: 0,
        fetchImpl: createMockGemini().fetchImpl,
      },
      { text: 'dogs', task: 'RETRIEVAL_QUERY' },
    );
    const base = {
      sql,
      tenantId: principal.tenantId,
      model: 'gemini-embedding-2',
      dimensions: 768,
      queryVector: toFloat32(bytes),
      filters: parseListQuery(
        {},
        resolveConfig(
          {
            database: { url: `sqlite://${path.join(dir, 'meta.sqlite')}` },
            storage: { s3: { bucket: 'filevora-test' } },
            queue: { redisUrl: TEST_REDIS_URL },
          },
          { FILEVORA_ENV: 'test' },
        ),
      ),
      minScoreMicros: 0,
      pageSize: 4,
    };
    const whole = await rankEmbeddings(base);
    const chunked = await rankEmbeddings({ ...base, chunkRows: 2 });
    assert.deepEqual(chunked, whole);
    assert.equal(whole.candidatesScored, 10);
    assert.equal(whole.hits.length, 4);
    assert.equal(whole.hasMore, true);
  },
);

test('retention that removes bytes also removes the embedding', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-search-retain-'));
  const gemini = createMockGemini();
  const stack = await startLocalStack(dir, {
    processing: { mode: 'sync', spawn: 'never' },
    retention: {
      enabled: true,
      unusedAfterDays: 1,
      gracePeriodDays: 0,
      cleanupIntervalMinutes: 1,
    },
    descriptions: {
      apiKey: 'test-key',
      fetchImpl: gemini.fetchImpl,
      retryDelayMs: 0,
      enabled: true,
    },
  });
  try {
    const old = await uploadText(stack.files, 'old.txt', 'A dog in the park.');
    const fresh = await uploadText(
      stack.files,
      'fresh.txt',
      'A cat on a sofa.',
    );
    const db = new DatabaseSync(path.join(dir, 'meta.sqlite'));
    const past = new Date(Date.now() - 3 * 86_400_000).toISOString();
    db.prepare(
      'UPDATE filevora_assets SET created_at = ?, last_accessed_at = ? WHERE id = ?',
    ).run(past, past, old.id);
    db.close();
    assert.equal(embeddingRows(dir).length, 2);
    const report = await stack.files.retentionSweep(
      { dryRun: false },
      { principal },
    );
    assert.equal(report.filesDeleted, 1);
    assert.deepEqual(
      embeddingRows(dir).map((row) => row.asset_id),
      [fresh.id],
    );
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function uploadBinary(
  files: Files,
  filename: string,
  mimeType: string,
  body: Uint8Array,
) {
  const session = await files.createUpload(
    { filename, mimeType, bytes: body.byteLength, describe: true },
    { principal },
  );
  const chunk = 64 * 1024;
  for (let at = 0, part = 1; at < body.byteLength; at += chunk, part += 1) {
    await files.writePart(session.id, part, body.subarray(at, at + chunk), {
      principal,
    });
  }
  return files.completeUpload(session.id, {}, { principal });
}

async function bigPng(width: number, height: number) {
  const sharp = (await import('sharp')).default;
  return new Uint8Array(
    await sharp({
      create: {
        width,
        height,
        channels: 3,
        background: { r: 200, g: 120, b: 40 },
      },
    })
      .png()
      .toBuffer(),
  );
}

async function pdfWithPages(pages: number) {
  const { PDFDocument } = await import('pdf-lib');
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) pdf.addPage();
  return new Uint8Array(await pdf.save());
}

withFiles(
  'an image is embedded as a JPEG rendition together with its description',
  async ({ dir, gemini, files }) => {
    const image = await uploadBinary(
      files,
      'hill.png',
      'image/png',
      await bigPng(3000, 2000),
    );
    assert.equal(image.description?.status, 'done');
    const calls = gemini.embedCalls.filter(
      (call) => call.task !== 'RETRIEVAL_QUERY',
    );
    assert.equal(calls.length, 1);
    const call = calls[0]!;
    assert.equal(call.file?.mime, 'image/jpeg');
    assert.ok(call.file!.bytes > 0);
    const parts = (
      call.body.content as {
        parts: Array<{
          text?: string;
          inline_data?: { data: string };
        }>;
      }
    ).parts;
    assert.equal(parts.length, 2);
    assert.match(parts[0]!.text ?? '', /calm landscape/);
    assert.equal('taskType' in call.body, false);
    const sharp = (await import('sharp')).default;
    const meta = await sharp(
      Buffer.from(parts[1]!.inline_data!.data, 'base64'),
    ).metadata();
    assert.equal(meta.format, 'jpeg');
    assert.equal(
      Math.max(meta.width ?? 0, meta.height ?? 0),
      EMBED_FILE_LIMITS.imageLongEdge,
    );
    assert.deepEqual(
      embeddingRows(dir).map((row) => [row.source, row.model]),
      [['file+description', 'gemini-embedding-2']],
    );
    const found = await files.semanticSearch(
      { query: 'landscape' },
      { principal },
    );
    assert.equal(found.meta.model, 'gemini-embedding-2');
  },
);

withFiles(
  'a text file is embedded from its description only',
  async ({ dir, gemini, files }) => {
    await uploadText(files, 'dog.txt', 'A dog plays in the park.');
    const call = gemini.embedCalls.find(
      (entry) => entry.task !== 'RETRIEVAL_QUERY',
    );
    assert.equal(call?.file, undefined);
    assert.equal((call?.body.content as { parts: unknown[] }).parts.length, 1);
    assert.deepEqual(
      embeddingRows(dir).map((row) => row.source),
      ['description'],
    );
  },
);

withFiles(
  'a PDF within the page limit is sent as is, a longer one falls back',
  async ({ dir, gemini, files }) => {
    const short = await uploadBinary(
      files,
      'short.pdf',
      'application/pdf',
      await pdfWithPages(2),
    );
    const long = await uploadBinary(
      files,
      'long.pdf',
      'application/pdf',
      await pdfWithPages(EMBED_FILE_LIMITS.pdfPages + 1),
    );
    const bySource = new Map(
      embeddingRows(dir).map((row) => [row.asset_id, row.source]),
    );
    assert.equal(bySource.get(short.id), 'file+description');
    assert.equal(bySource.get(long.id), 'description');
    const files2 = gemini.embedCalls
      .filter((call) => call.file)
      .map((call) => call.file?.mime);
    assert.deepEqual(files2, ['application/pdf']);
  },
);

withFiles(
  'a file Google rejects is embedded as its description and logged',
  async ({ dir, gemini, files }) => {
    gemini.embedFailureFor = (mime) => (mime ? { status: 400 } : undefined);
    const image = await uploadBinary(
      files,
      'hill.png',
      'image/png',
      await bigPng(64, 64),
    );
    assert.equal(image.description?.status, 'done');
    assert.equal(gemini.embedCalls.length, 2);
    assert.deepEqual(
      embeddingRows(dir).map((row) => row.source),
      ['description'],
    );
  },
);

test('prepareEmbeddingFile renders images and explains every fallback', async () => {
  const sharp = (await import('sharp')).default;
  const base = { ffprobePath: 'ffprobe-does-not-exist', maxPixels: 40_000_000 };
  const webp = new Uint8Array(
    await sharp({
      create: {
        width: 2000,
        height: 500,
        channels: 3,
        background: '#336699',
      },
    })
      .webp()
      .toBuffer(),
  );
  const jpeg = await prepareEmbeddingFile({
    ...base,
    bytes: webp,
    mime: 'image/webp',
  });
  assert.ok('file' in jpeg);
  assert.equal(jpeg.file.mime, 'image/jpeg');
  assert.equal((await sharp(jpeg.file.bytes).metadata()).width, 1024);

  const transparent = new Uint8Array(
    await sharp({
      create: {
        width: 40,
        height: 40,
        channels: 4,
        background: { r: 255, g: 0, b: 0, alpha: 0.4 },
      },
    })
      .png()
      .toBuffer(),
  );
  const png = await prepareEmbeddingFile({
    ...base,
    bytes: transparent,
    mime: 'image/png',
  });
  assert.ok('file' in png);
  assert.equal(png.file.mime, 'image/png');

  const broken = await prepareEmbeddingFile({
    ...base,
    bytes: new Uint8Array([1, 2, 3]),
    mime: 'image/heic',
  });
  assert.ok('reason' in broken);
  assert.match(broken.reason, /^image rendition failed/);

  const text = await prepareEmbeddingFile({
    ...base,
    bytes: new Uint8Array(1),
    mime: 'text/plain',
  });
  assert.ok('reason' in text);

  const m4a = await prepareEmbeddingFile({
    ...base,
    bytes: new Uint8Array(1),
    mime: 'audio/mp4',
  });
  assert.ok('reason' in m4a);
  assert.match(m4a.reason, /not MP3 or WAV/);

  const longAudio = await prepareEmbeddingFile({
    ...base,
    bytes: new Uint8Array(10),
    mime: 'audio/mpeg',
    durationMs: 181_000,
  });
  assert.ok('reason' in longAudio);
  assert.match(longAudio.reason, /limit is 180 s/);

  const longVideo = await prepareEmbeddingFile({
    ...base,
    bytes: new Uint8Array(10),
    mime: 'video/mp4',
    durationMs: 121_000,
  });
  assert.ok('reason' in longVideo);

  const okVideo = await prepareEmbeddingFile({
    ...base,
    bytes: new Uint8Array(10),
    mime: 'video/mp4',
    durationMs: 60_000,
  });
  assert.ok('file' in okVideo);
  assert.equal(okVideo.file.mime, 'video/mp4');

  const bigAudio = await prepareEmbeddingFile({
    ...base,
    bytes: new Uint8Array(EMBED_FILE_LIMITS.maxFileBytes + 1),
    mime: 'audio/wav',
    durationMs: 10_000,
  });
  assert.ok('reason' in bigAudio);

  const unprobeable = await prepareEmbeddingFile({
    ...base,
    bytes: new Uint8Array(10),
    mime: 'audio/wav',
  });
  assert.ok('reason' in unprobeable, 'an original with no ffprobe falls back');
});

function fakeFfmpeg(dir: string, body: string) {
  const script = path.join(dir, 'ffmpeg-fake.sh');
  writeFileSync(
    script,
    `#!/bin/sh\nfor last; do :; done\necho "$@" > "${dir}/args.txt"\n${body}\n`,
  );
  chmodSync(script, 0o755);
  return script;
}

test('convertAudioToMp3 asks ffmpeg for a mono MP3 trimmed to 180 s and cleans up', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-fake-ffmpeg-'));
  try {
    const ffmpegPath = fakeFfmpeg(dir, 'printf "ID3fake" > "$last"');
    const result = await convertAudioToMp3({
      sourcePath: '/tmp/in.m4a',
      ffmpegPath,
    });
    assert.ok('file' in result);
    assert.equal(result.file.mime, 'audio/mpeg');
    assert.equal(Buffer.from(result.file.bytes).toString(), 'ID3fake');
    const args = readFileSync(path.join(dir, 'args.txt'), 'utf8');
    assert.match(args, /-i \/tmp\/in\.m4a/);
    assert.match(args, /-t 180/);
    assert.match(args, /-ac 1/);
    assert.match(args, /-c:a libmp3lame/);
    const output = args.trim().split(' ').at(-1)!;
    assert.equal(existsSync(output), false, 'the temp output is removed');
    assert.equal(existsSync(path.dirname(output)), false);

    const failing = await convertAudioToMp3({
      sourcePath: '/tmp/in.m4a',
      ffmpegPath: fakeFfmpeg(dir, 'exit 1'),
    });
    assert.ok('reason' in failing);
    assert.match(failing.reason, /conversion to MP3 failed/);

    const empty = await convertAudioToMp3({
      sourcePath: '/tmp/in.m4a',
      ffmpegPath: fakeFfmpeg(dir, ': > "$last"'),
    });
    assert.ok('reason' in empty);

    const huge = await convertAudioToMp3({
      sourcePath: '/tmp/in.m4a',
      ffmpegPath: fakeFfmpeg(
        dir,
        `head -c ${EMBED_FILE_LIMITS.maxFileBytes + 1} /dev/zero > "$last"`,
      ),
    });
    assert.ok('reason' in huge);
    assert.match(huge.reason, /converted MP3 is/);

    const missing = await convertAudioToMp3({
      sourcePath: '/tmp/in.m4a',
      ffmpegPath: path.join(dir, 'no-such-ffmpeg'),
    });
    assert.ok('reason' in missing);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function toneFile(extension: string, seconds: number): Uint8Array | undefined {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-tone-'));
  const file = path.join(dir, `tone.${extension}`);
  try {
    const result = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        `sine=frequency=440:sample_rate=8000:duration=${seconds}`,
        '-ac',
        '1',
        file,
      ],
      { stdio: 'ignore' },
    );
    return result.status === 0 ? new Uint8Array(readFileSync(file)) : undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function mp3Seconds(base64: string): number {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-probe-'));
  try {
    const file = path.join(dir, 'probe.mp3');
    writeFileSync(file, Buffer.from(base64, 'base64'));
    const out = spawnSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'csv=p=0',
        file,
      ],
      { encoding: 'utf8' },
    );
    return Number(out.stdout.trim());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

withFiles(
  'audio without an MP3 or WAV rendition is converted to a mono MP3 for embedding',
  async ({ dir, gemini, files }, t) => {
    const ogg = toneFile('ogg', 2);
    if (!ogg) {
      t.skip('ffmpeg is not installed');
      return;
    }
    const audio = await uploadBinary(files, 'tone.ogg', 'audio/ogg', ogg);
    assert.equal(audio.description?.status, 'done');
    const call = gemini.embedCalls.find((entry) => entry.file);
    assert.equal(call?.file?.mime, 'audio/mpeg');
    assert.deepEqual(
      embeddingRows(dir).map((row) => row.source),
      ['file+description'],
    );
  },
);

withFiles(
  'audio longer than 180 s is trimmed to 180 s instead of falling back',
  async ({ gemini, files }, t) => {
    const wav = toneFile('wav', 200);
    if (!wav) {
      t.skip('ffmpeg is not installed');
      return;
    }
    await uploadBinary(files, 'long.wav', 'audio/wav', wav);
    const call = gemini.embedCalls.find((entry) => entry.file);
    assert.equal(call?.file?.mime, 'audio/mpeg');
    const parts = (
      call!.body.content as { parts: Array<{ inline_data?: { data: string } }> }
    ).parts;
    const seconds = mp3Seconds(parts[1]!.inline_data!.data);
    assert.ok(seconds > 170 && seconds <= 181, String(seconds));
  },
);
