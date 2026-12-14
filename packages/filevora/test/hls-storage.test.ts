import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  type Dirent,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { Parser } from 'm3u8-parser';
import { FileSdkError } from '../dist/errors/error.js';
import { sweepStaleHlsPackages } from '../dist/hls/cleanup.js';
import {
  HLS_MIME,
  HLS_SUBPATH_RE,
  hlsFilePrefix,
  hlsPackagePrefix,
} from '../dist/hls/keys.js';
import type { HlsOptions } from '../dist/hls/ladder.js';
import { readHlsMetadata } from '../dist/hls/metadata.js';
import {
  type PublishHlsInput,
  publishHlsPackage,
} from '../dist/hls/publish.js';
import { createId } from '../dist/ids.js';
import { insertJobRow, touchJobRow } from '../dist/jobs/store.js';
import { openBackend } from '../dist/metadata/backend.js';
import { openMysql } from '../dist/metadata/mysql-sql.js';
import { openPostgres } from '../dist/metadata/postgres-sql.js';
import type { Sql } from '../dist/metadata/sqlite.js';
import { readAll, openStorage } from '../dist/storage/stage.js';
import { createTestFiles, type TestFiles } from '../dist/testing/index.js';
import type { PutObjectInput, StorageDriver } from '../dist/types/index.js';

const SLOW = { timeout: 180_000 };

let root = '';
let available = false;
const media = { land: '', long: '', silent: '' };

function ffmpeg(args: string[]): void {
  const result = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-y', ...args],
    { encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`ffmpeg failed: ${result.stderr}`);
}

function source(file: string, seconds: number): void {
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    `testsrc2=size=1280x720:rate=30:duration=${seconds}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:duration=${seconds}`,
    '-shortest',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '30',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    file,
  ]);
}

before(() => {
  if (spawnSync('ffmpeg', ['-version']).status !== 0) return;
  if (spawnSync('ffprobe', ['-version']).status !== 0) return;
  root = mkdtempSync(path.join(tmpdir(), 'filevora-hls-storage-'));
  media.land = path.join(root, 'land.mp4');
  media.long = path.join(root, 'long.mp4');
  source(media.land, 20);
  source(media.long, 30);
  media.silent = path.join(root, 'silent.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=640x360:rate=25:duration=6',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-pix_fmt',
    'yuv420p',
    media.silent,
  ]);
  available = true;
});

after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function skipWithoutFfmpeg(t: { skip: (message?: string) => void }): boolean {
  if (available) return false;
  t.skip('ffmpeg and ffprobe are not available');
  return true;
}

const OPTIONS: HlsOptions = {
  renditions: [360, 720],
  segmentSeconds: 2,
  audio: 'shared',
  segmentFormat: 'fmp4',
  bitrates: {},
};

interface Harness {
  testFiles: TestFiles;
  sql: Sql;
  storage: StorageDriver;
  ctx: { principal: TestFiles['principal'] };
  close(): Promise<void>;
}

async function harness(
  overrides: Parameters<typeof createTestFiles>[0] = {},
): Promise<Harness> {
  const testFiles = await createTestFiles(overrides);
  const sql = await openBackend(testFiles.files.config);
  const storage = await openStorage(testFiles.files.config.storage);
  return {
    testFiles,
    sql,
    storage,
    ctx: { principal: testFiles.principal },
    async close() {
      await storage.close?.();
      await sql.close();
      await testFiles.close();
    },
  };
}

interface FileArg {
  id: string;
  tenant_id: string;
  detected_mime: string | null;
  original_object_key: string | null;
}

async function uploadVideo(h: Harness, file: string): Promise<FileArg> {
  const body = new Uint8Array(readFileSync(file));
  const { files } = h.testFiles;
  const session = await files.createUpload(
    {
      filename: path.basename(file),
      mimeType: 'video/mp4',
      bytes: body.byteLength,
      // A preset without video encoding, so an original exists quickly.
      preset: 'poster',
    },
    h.ctx,
  );
  for (let part = 1; part <= session.partCount; part += 1) {
    const start = (part - 1) * session.partSize;
    await files.writePart(
      session.id,
      part,
      body.subarray(start, start + session.partSize),
      h.ctx,
    );
  }
  const record = await files.completeUpload(session.id, {}, h.ctx);
  const row = await h.sql.get<FileArg>(
    'SELECT id, tenant_id, detected_mime, original_object_key FROM files WHERE id = ?',
    [record.id],
  );
  assert.ok(row?.original_object_key, 'the upload has an original');
  return row;
}

function publish(
  h: Harness,
  file: FileArg,
  overrides: Partial<PublishHlsInput> = {},
) {
  return publishHlsPackage({
    sql: h.sql,
    storage: h.storage,
    file,
    options: OPTIONS,
    recipeId: 'video-hls',
    ffmpeg: 'ffmpeg',
    ffprobe: 'ffprobe',
    timeoutMs: 120_000,
    maxDurationSeconds: 600,
    maxOutputHeight: 1080,
    jobId: createId('job'),
    onlyFailed: false,
    ...overrides,
  });
}

interface HlsRow {
  id: string;
  recipe_id: string;
  storage_key: string;
  mime: string;
  bytes: number;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  checksum: string;
  status: string;
  metadata_json: string | null;
}

async function hlsRows(h: Harness, fileId: string): Promise<HlsRow[]> {
  return h.sql.all<HlsRow>(
    `SELECT id, recipe_id, storage_key, mime, bytes, width, height, duration_ms, checksum, status, metadata_json
     FROM variants WHERE file_id = ? AND name = 'hls'`,
    [fileId],
  );
}

/** Package ids present under `{tenant}/{fileId}_hls/`. */
async function packagesOf(h: Harness, file: FileArg): Promise<string[]> {
  const prefix = hlsFilePrefix(file.tenant_id, file.id);
  const ids = new Set<string>();
  for (const item of await h.storage.list(prefix)) {
    ids.add(item.key.slice(prefix.length).split('/')[0] ?? '');
  }
  return [...ids].sort();
}

function parseM3u8(text: string) {
  const parser = new Parser();
  parser.push(text);
  parser.end();
  return parser.manifest;
}

async function text(storage: StorageDriver, key: string): Promise<string> {
  return Buffer.from(await readAll(await storage.getObject(key))).toString(
    'utf8',
  );
}

function resolve(fromKey: string, uri: string): string {
  return path.posix.normalize(
    path.posix.join(path.posix.dirname(fromKey), uri),
  );
}

/** Every key the master and its media playlists reference, resolved relative to each playlist. */
async function referencedKeys(
  storage: StorageDriver,
  masterKey: string,
): Promise<string[]> {
  const master = parseM3u8(await text(storage, masterKey));
  const playlists = (master.playlists ?? []).map((playlist) => playlist.uri);
  for (const group of Object.values(master.mediaGroups?.AUDIO ?? {})) {
    for (const rendition of Object.values(group)) {
      if (rendition.uri) playlists.push(rendition.uri);
    }
  }
  assert.ok(playlists.length > 0, 'the master lists playlists');
  const keys = new Set<string>([masterKey]);
  for (const uri of playlists) {
    const playlistKey = resolve(masterKey, uri);
    keys.add(playlistKey);
    const mediaPlaylist = parseM3u8(await text(storage, playlistKey));
    assert.ok(mediaPlaylist.endList, `${uri} is a finished VOD playlist`);
    assert.ok((mediaPlaylist.segments ?? []).length > 0, `${uri} has segments`);
    for (const segment of mediaPlaylist.segments ?? []) {
      keys.add(resolve(playlistKey, segment.uri));
      if (segment.map?.uri) keys.add(resolve(playlistKey, segment.map.uri));
    }
  }
  return [...keys];
}

interface Put {
  key: string;
  at: number;
}

/** Storage that records every PUT and lets a test hook into it. */
function spyStorage(
  storage: StorageDriver,
  hook?: (input: PutObjectInput, index: number) => Promise<void> | void,
): { storage: StorageDriver; puts: Put[] } {
  const puts: Put[] = [];
  return {
    puts,
    storage: {
      ...storage,
      async putObject(input) {
        const index = puts.length;
        puts.push({ key: input.key, at: Date.now() });
        await hook?.(input, index);
        return storage.putObject(input);
      },
    },
  };
}

function isSegment(key: string): boolean {
  return /\/seg_\d{5}\.(?:m4s|ts)$/.test(key);
}

function dirStats(dir: string): { segments: number; bytes: number } {
  let segments = 0;
  let bytes = 0;
  const walk = (current: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      try {
        bytes += statSync(full).size;
      } catch {
        continue;
      }
      if (entry.name.startsWith('seg_')) segments += 1;
    }
  };
  walk(dir);
  return { segments, bytes };
}

function hasCode(code: string) {
  return (error: unknown) =>
    error instanceof FileSdkError && error.code === code;
}

test(
  'publish stores a complete package and points the hls row at it',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const h = await harness();
    try {
      const file = await uploadVideo(h, media.land);
      let tempDir = '';
      const progress: number[] = [];
      const result = await publish(h, file, {
        onTempDir: (dir) => {
          tempDir = dir;
        },
        onProgress: (ratio) => progress.push(ratio),
      });
      assert.equal(result.skipped, false);
      assert.equal(result.previousPackageId, null);
      assert.match(result.packageId, /^hlp_[A-Za-z0-9_-]+$/);

      const rows = await hlsRows(h, file.id);
      assert.equal(rows.length, 1);
      const row = rows[0] as HlsRow;
      const prefix = hlsPackagePrefix(
        file.tenant_id,
        file.id,
        result.packageId,
      );
      assert.equal(row.status, 'ready');
      assert.equal(row.mime, HLS_MIME);
      assert.equal(row.mime, 'application/vnd.apple.mpegurl');
      assert.equal(row.recipe_id, 'video-hls');
      assert.equal(row.storage_key, `${prefix}master.m3u8`);
      assert.equal(row.width, 1280);
      assert.equal(row.height, 720);
      assert.ok(Math.abs(Number(row.duration_ms) - 20_000) < 200);
      assert.match(row.checksum, /^[0-9a-f]{64}$/);

      const listed = await h.storage.list(prefix);
      const total = listed.reduce((sum, item) => sum + item.bytes, 0);
      assert.equal(Number(row.bytes), total);
      assert.equal(result.bytes, total);
      for (const item of listed) {
        assert.match(item.key.slice(prefix.length), HLS_SUBPATH_RE);
        const head = await h.storage.headObject(item.key);
        assert.equal(head?.bytes, item.bytes);
      }

      const metadata = readHlsMetadata(row.metadata_json);
      assert.ok(metadata);
      assert.equal(metadata.packageId, result.packageId);
      assert.equal(metadata.segmentSeconds, 2);
      assert.equal(metadata.segmentFormat, 'fmp4');
      assert.equal(metadata.audio, 'shared');
      assert.equal(metadata.encoder, 'libx264');
      assert.deepEqual(
        metadata.renditions.map((rendition) => [
          rendition.name,
          rendition.width,
          rendition.height,
        ]),
        [
          ['360p', 640, 360],
          ['720p', 1280, 720],
        ],
      );
      assert.equal(
        metadata.segmentCount,
        listed.filter((item) => isSegment(item.key)).length,
      );

      const master = parseM3u8(await text(h.storage, row.storage_key));
      assert.equal(master.playlists?.length, 2);
      const renditions = metadata.renditions;
      for (const playlist of master.playlists ?? []) {
        const name: string = playlist.uri.split('/')[0] ?? '';
        const rendition: (typeof renditions)[number] | undefined =
          renditions.find((entry) => entry.name === name);
        assert.equal(rendition?.bitrate, playlist.attributes.BANDWIDTH);
        assert.equal(rendition?.codecs, playlist.attributes.CODECS);
      }
      const referenced = await referencedKeys(h.storage, row.storage_key);
      const stored = new Set(listed.map((item) => item.key));
      for (const key of referenced) {
        assert.ok(key.startsWith(prefix), `${key} stays under the package`);
        assert.ok(stored.has(key), `${key} exists in storage`);
      }
      // Nothing unreferenced was uploaded.
      assert.equal(referenced.length, stored.size);

      assert.ok(tempDir, 'the temp dir was reported');
      assert.equal(existsSync(tempDir), false, 'the temp dir is removed');
      assert.equal(progress.at(-1), 1);
      for (let index = 1; index < progress.length; index += 1) {
        assert.ok(
          (progress[index] as number) >= (progress[index - 1] as number),
        );
      }

      // Over-long sources use the existing video limit error and upload nothing.
      const other = await uploadVideo(h, media.land);
      await assert.rejects(
        publish(h, other, { maxDurationSeconds: 10 }),
        hasCode('INVALID_RECIPE'),
      );
      assert.deepEqual(await packagesOf(h, other), []);
      assert.deepEqual(await hlsRows(h, other.id), []);
    } finally {
      await h.close();
    }
  },
);

test(
  'segments upload while FFmpeg runs and the master is written last',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const h = await harness();
    try {
      const file = await uploadVideo(h, media.long);
      const spy = spyStorage(h.storage);
      let pid = 0;
      let exitedAt = 0;
      const watcher = setInterval(() => {
        if (!pid || exitedAt) return;
        try {
          process.kill(pid, 0);
        } catch {
          exitedAt = Date.now();
        }
      }, 5);
      try {
        await publish(h, file, {
          storage: spy.storage,
          uploadPollMs: 50,
          onPid: (value) => {
            pid = value;
          },
        });
      } finally {
        clearInterval(watcher);
      }
      assert.ok(pid > 0, 'FFmpeg reported its pid');
      assert.ok(exitedAt > 0, 'FFmpeg exit was observed');
      const firstSegment = spy.puts.find((put) => isSegment(put.key));
      assert.ok(firstSegment, 'segments were uploaded');
      assert.ok(
        firstSegment.at < exitedAt,
        'the first segment was uploaded before FFmpeg exited',
      );
      const last = spy.puts.at(-1);
      assert.ok(
        last?.key.endsWith('/master.m3u8'),
        'master.m3u8 is the last PUT',
      );
      assert.equal(
        spy.puts.filter((put) => put.key.endsWith('/master.m3u8')).length,
        1,
      );
      // Playlists and init segments follow every media segment.
      const lastSegment = spy.puts.findLastIndex((put) => isSegment(put.key));
      const firstPlaylist = spy.puts.findIndex((put) =>
        put.key.endsWith('/index.m3u8'),
      );
      const firstInit = spy.puts.findIndex((put) =>
        /\/init_?\d*\.mp4$/.test(put.key),
      );
      assert.ok(lastSegment < firstInit && firstInit < firstPlaylist);
    } finally {
      await h.close();
    }
  },
);

test(
  'local disk stays bounded while the package is encoded',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const h = await harness();
    try {
      const file = await uploadVideo(h, media.long);
      let tempDir = '';
      let peakSegments = 0;
      let peakBytes = 0;
      const sample = () => {
        if (!tempDir) return;
        const stats = dirStats(path.join(tempDir, 'out'));
        peakSegments = Math.max(peakSegments, stats.segments);
        peakBytes = Math.max(peakBytes, stats.bytes);
      };
      const sampler = setInterval(sample, 200);
      const concurrency = 4;
      let result;
      try {
        result = await publish(h, file, {
          uploadPollMs: 20,
          uploadConcurrency: concurrency,
          onTempDir: (dir) => {
            tempDir = dir;
          },
          onProgress: sample,
        });
      } finally {
        clearInterval(sampler);
      }
      assert.ok(peakSegments > 0, 'local segments were sampled during encode');
      const renditions = OPTIONS.renditions.length;
      const audio = 1;
      assert.ok(
        peakSegments <= renditions + audio + concurrency + 2,
        `at most ${renditions + audio + concurrency + 2} local segments (peak ${peakSegments})`,
      );
      assert.ok(
        peakBytes < 0.6 * result.bytes,
        `peak local bytes ${peakBytes} stay below 60% of the package (${result.bytes})`,
      );
    } finally {
      await h.close();
    }
  },
);

test(
  'a second publish switches atomically and the old package is served until then',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const h = await harness();
    try {
      const file = await uploadVideo(h, media.land);
      const first = await publish(h, file);
      const firstPrefix = hlsPackagePrefix(
        file.tenant_id,
        file.id,
        first.packageId,
      );

      // While the second package uploads (slowly), the row's playlists resolve.
      let servedChecks = 0;
      const servedErrors: unknown[] = [];
      const slow = spyStorage(h.storage, async (input) => {
        if (!isSegment(input.key)) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (servedChecks >= 3) return;
        servedChecks += 1;
        try {
          const row = (await hlsRows(h, file.id))[0] as HlsRow;
          assert.ok(row.storage_key.startsWith(firstPrefix));
          for (const key of await referencedKeys(h.storage, row.storage_key)) {
            await readAll(await h.storage.getObject(key));
          }
        } catch (error) {
          servedErrors.push(error);
        }
      });

      // Meanwhile, every row read points at a master that exists.
      let polling = true;
      let polls = 0;
      const seenMasters = new Set<string>();
      const missing: string[] = [];
      const poller = (async () => {
        while (polling) {
          const row = (await hlsRows(h, file.id))[0];
          if (row) {
            seenMasters.add(row.storage_key);
            if (!(await h.storage.headObject(row.storage_key))) {
              missing.push(row.storage_key);
            }
          }
          polls += 1;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      })();
      let second;
      try {
        second = await publish(h, file, { storage: slow.storage });
        // Let the poller finish one whole read that starts after the switch,
        // so it has seen the new master (it may be mid-read of the old row
        // when publish returns).
        const after = polls + 2;
        while (polls < after) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      } finally {
        polling = false;
        await poller;
      }

      assert.deepEqual(servedErrors, []);
      assert.ok(servedChecks > 0, 'the old package was read during the upload');
      assert.ok(polls > 10, 'the row was polled during the publish');
      assert.deepEqual(
        missing,
        [],
        'the row never pointed at a missing master',
      );
      assert.notEqual(second.packageId, first.packageId);
      assert.equal(second.previousPackageId, first.packageId);
      const rows = await hlsRows(h, file.id);
      assert.equal(rows.length, 1);
      assert.equal(
        rows[0]?.storage_key,
        `${hlsPackagePrefix(file.tenant_id, file.id, second.packageId)}master.m3u8`,
      );
      assert.ok(seenMasters.has(rows[0]?.storage_key ?? ''));
      assert.deepEqual(await h.storage.list(firstPrefix), []);
      assert.deepEqual(await packagesOf(h, file), [second.packageId]);
    } finally {
      await h.close();
    }
  },
);

test(
  'a failed segment upload removes the new package and keeps the old one',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const h = await harness();
    try {
      const file = await uploadVideo(h, media.land);
      const first = await publish(h, file);
      const before = await hlsRows(h, file.id);
      let segmentPuts = 0;
      const failing = spyStorage(h.storage, (input) => {
        if (!isSegment(input.key)) return;
        segmentPuts += 1;
        if (segmentPuts === 3) throw new Error('simulated S3 outage');
      });
      await assert.rejects(
        publish(h, file, { storage: failing.storage, uploadPollMs: 50 }),
        hasCode('STORAGE_UNAVAILABLE'),
      );
      assert.deepEqual(await packagesOf(h, file), [first.packageId]);
      assert.deepEqual(await hlsRows(h, file.id), before);
      const row = before[0] as HlsRow;
      for (const key of await referencedKeys(h.storage, row.storage_key)) {
        assert.ok(await h.storage.headObject(key), `${key} is still stored`);
      }
    } finally {
      await h.close();
    }
  },
);

test(
  'a failed master upload removes the new package and keeps the old one',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const h = await harness();
    try {
      const file = await uploadVideo(h, media.land);
      const first = await publish(h, file);
      const before = await hlsRows(h, file.id);
      // Every segment and media playlist uploads; the master (written last) fails.
      const failing = spyStorage(h.storage, (input) => {
        if (input.key.endsWith('/master.m3u8')) {
          throw new Error('simulated S3 outage');
        }
      });
      await assert.rejects(
        publish(h, file, { storage: failing.storage, uploadPollMs: 50 }),
        hasCode('STORAGE_UNAVAILABLE'),
      );
      assert.ok(failing.puts.some((put) => isSegment(put.key)));
      assert.equal(
        failing.puts.at(-1)?.key.endsWith('/master.m3u8'),
        true,
        'the master is the last object written',
      );
      assert.deepEqual(await packagesOf(h, file), [first.packageId]);
      assert.deepEqual(await hlsRows(h, file.id), before);
    } finally {
      await h.close();
    }
  },
);

test(
  'cancelling removes the new package and keeps the old one',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const h = await harness();
    try {
      const file = await uploadVideo(h, media.land);
      const first = await publish(h, file);
      const before = await hlsRows(h, file.id);
      const controller = new AbortController();
      const cancelling = spyStorage(h.storage, (input) => {
        if (isSegment(input.key)) controller.abort();
      });
      await assert.rejects(
        publish(h, file, {
          storage: cancelling.storage,
          signal: controller.signal,
          uploadPollMs: 50,
        }),
        hasCode('CANCELLED'),
      );
      assert.ok(cancelling.puts.some((put) => isSegment(put.key)));
      assert.deepEqual(await packagesOf(h, file), [first.packageId]);
      assert.deepEqual(await hlsRows(h, file.id), before);
    } finally {
      await h.close();
    }
  },
);

test(
  'a file trashed before the row switch is not published',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const h = await harness();
    try {
      const file = await uploadVideo(h, media.land);
      const trashing = spyStorage(h.storage, async (input) => {
        if (input.key.endsWith('/master.m3u8')) {
          await h.testFiles.files.trash(file.id, h.ctx);
        }
      });
      await assert.rejects(
        publish(h, file, { storage: trashing.storage }),
        hasCode('CANCELLED'),
      );
      assert.ok(trashing.puts.some((put) => put.key.endsWith('/master.m3u8')));
      assert.deepEqual(await packagesOf(h, file), []);
      assert.deepEqual(await hlsRows(h, file.id), []);
    } finally {
      await h.close();
    }
  },
);

test(
  'onlyFailed keeps a ready package and uploads nothing',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const h = await harness();
    try {
      const file = await uploadVideo(h, media.land);
      const first = await publish(h, file);
      const before = await hlsRows(h, file.id);
      for (const onlyFailed of [true, undefined]) {
        const spy = spyStorage(h.storage);
        const again = await publish(h, file, {
          storage: spy.storage,
          onlyFailed,
        });
        assert.equal(again.skipped, true);
        assert.equal(again.packageId, first.packageId);
        assert.equal(spy.puts.length, 0);
      }
      assert.deepEqual(await hlsRows(h, file.id), before);
    } finally {
      await h.close();
    }
  },
);

test(
  'the sweep removes stale packages unless a job may be writing one',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const h = await harness();
    try {
      const file = await uploadVideo(h, media.land);
      const current = await publish(h, file);
      const filePrefix = hlsFilePrefix(file.tenant_id, file.id);
      const orphan = `${filePrefix}hlp_orphan/seg_00000.m4s`;
      await h.storage.putObject({
        key: orphan,
        body: Buffer.from('stale'),
        contentType: 'video/iso.segment',
      });

      const jobId = createId('job');
      await insertJobRow(h.sql, {
        id: jobId,
        tenantId: file.tenant_id,
        fileId: file.id,
        type: 'hls',
        maxAttempts: 1,
      });
      await touchJobRow(h.sql, jobId, { state: 'running' });
      const kept = await sweepStaleHlsPackages({
        sql: h.sql,
        storage: h.storage,
        graceMs: 0,
      });
      assert.equal(kept.checkedFiles, 1);
      assert.equal(kept.deletedPackages, 0);
      assert.ok(await h.storage.headObject(orphan), 'an active job keeps it');

      await touchJobRow(h.sql, jobId, { state: 'succeeded' });
      const dry = await sweepStaleHlsPackages({
        sql: h.sql,
        storage: h.storage,
        graceMs: 0,
        dryRun: true,
      });
      assert.equal(dry.deletedPackages, 1);
      assert.ok(
        await h.storage.headObject(orphan),
        'a dry run deletes nothing',
      );

      const swept = await sweepStaleHlsPackages({
        sql: h.sql,
        storage: h.storage,
        graceMs: 0,
      });
      assert.deepEqual(swept, {
        checkedFiles: 1,
        deletedPackages: 1,
        deletedObjects: 1,
      });
      assert.equal(await h.storage.headObject(orphan), null);
      assert.deepEqual(await packagesOf(h, file), [current.packageId]);

      // Wired into retention cleanup; --dry-run leaves the orphan.
      await h.storage.putObject({
        key: orphan,
        body: Buffer.from('stale'),
        contentType: 'video/iso.segment',
      });
      const dryReport = await h.testFiles.files.retentionSweep(
        { dryRun: true },
        h.ctx,
      );
      assert.equal(dryReport.hlsPackagesDeleted, 0);
      assert.ok(await h.storage.headObject(orphan));
      const report = await h.testFiles.files.retentionSweep({}, h.ctx);
      assert.equal(report.hlsPackagesDeleted, 1);
      assert.equal(await h.storage.headObject(orphan), null);
      assert.deepEqual(await packagesOf(h, file), [current.packageId]);
    } finally {
      await h.close();
    }
  },
);

test(
  'the sweep finds an orphan left by the first publish of a combined custom preset',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const h = await harness({
      presets: {
        'stream-kit': {
          family: 'video',
          operations: [
            { op: 'video.hls', renditions: [240] },
            { op: 'video.poster' },
          ],
        },
      },
    });
    try {
      const file = await uploadVideo(h, media.land);
      // A worker died during the first publish of the combined preset: its
      // `preset` job is no longer active, no `hls` row and no `hls` job exist.
      await h.sql.run('UPDATE files SET preset = ? WHERE id = ?', [
        'stream-kit',
        file.id,
      ]);
      const jobId = createId('job');
      await insertJobRow(h.sql, {
        id: jobId,
        tenantId: file.tenant_id,
        fileId: file.id,
        type: 'preset',
        maxAttempts: 1,
      });
      await touchJobRow(h.sql, jobId, { state: 'running' });
      const orphan = `${hlsFilePrefix(file.tenant_id, file.id)}hlp_crashed/360p/seg_00000.m4s`;
      await h.storage.putObject({
        key: orphan,
        body: Buffer.from('stale'),
        contentType: 'video/iso.segment',
      });
      assert.deepEqual(await hlsRows(h, file.id), []);

      // Without the preset names the file is not a candidate (pre-fix behaviour).
      const blind = await sweepStaleHlsPackages({
        sql: h.sql,
        storage: h.storage,
        graceMs: 0,
      });
      assert.equal(blind.checkedFiles, 0);

      // The running `preset` job may still be writing: kept.
      const busy = await h.testFiles.files.retentionSweep({}, h.ctx);
      assert.equal(busy.hlsPackagesDeleted, 0);
      assert.ok(await h.storage.headObject(orphan), 'an active job keeps it');

      await touchJobRow(h.sql, jobId, { state: 'failed' });
      // The emulator reports no modification time, so the grace period does
      // not hold the package back once no job is active.
      const report = await h.testFiles.files.retentionSweep({}, h.ctx);
      assert.equal(report.hlsPackagesDeleted, 1);
      assert.equal(await h.storage.headObject(orphan), null);
    } finally {
      await h.close();
    }
  },
);

test(
  'permanent delete removes every HLS package of the file',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const h = await harness();
    try {
      const file = await uploadVideo(h, media.land);
      await publish(h, file);
      await h.storage.putObject({
        key: `${hlsFilePrefix(file.tenant_id, file.id)}hlp_orphan/seg_00000.m4s`,
        body: Buffer.from('stale'),
      });
      assert.equal((await packagesOf(h, file)).length, 2);
      await h.testFiles.files.delete(file.id, h.ctx, { permanent: true });
      assert.deepEqual(
        await h.storage.list(hlsFilePrefix(file.tenant_id, file.id)),
        [],
      );
    } finally {
      await h.close();
    }
  },
);

test('publish and switch on MinIO', SLOW, async (t) => {
  if (skipWithoutFfmpeg(t)) return;
  const endpoint = process.env.FILEVORA_S3_ENDPOINT;
  if (!endpoint) {
    t.skip('FILEVORA_S3_ENDPOINT is not set');
    return;
  }
  const region = process.env.FILEVORA_S3_REGION ?? 'us-east-1';
  const accessKeyId = process.env.FILEVORA_S3_ACCESS_KEY_ID ?? 'local';
  const secretAccessKey =
    process.env.FILEVORA_S3_SECRET_ACCESS_KEY ?? 'localpassword';
  const bucket = process.env.FILEVORA_S3_BUCKET ?? 'filevora-ci';
  const client = new S3Client({
    region,
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });
  await client
    .send(new CreateBucketCommand({ Bucket: bucket }))
    .catch(() => undefined);
  client.destroy();
  const h = await harness({
    storage: {
      s3: { endpoint, bucket, region, accessKeyId, secretAccessKey },
    },
  } as Parameters<typeof createTestFiles>[0]);
  try {
    const file = await uploadVideo(h, media.land);
    const first = await publish(h, file);
    const firstRow = (await hlsRows(h, file.id))[0] as HlsRow;
    const firstPrefix = hlsPackagePrefix(
      file.tenant_id,
      file.id,
      first.packageId,
    );
    const listed = await h.storage.list(firstPrefix);
    assert.equal(
      Number(firstRow.bytes),
      listed.reduce((sum, item) => sum + item.bytes, 0),
    );
    for (const key of await referencedKeys(h.storage, firstRow.storage_key)) {
      assert.ok(
        listed.some((item) => item.key === key),
        `${key} exists`,
      );
    }
    assert.equal(
      (await h.storage.headObject(firstRow.storage_key))?.contentType,
      HLS_MIME,
    );
    const segment = listed.find((item) => item.key.endsWith('.m4s'));
    assert.equal(
      (await h.storage.headObject(segment?.key ?? ''))?.contentType,
      'video/iso.segment',
    );

    const second = await publish(h, file);
    assert.notEqual(second.packageId, first.packageId);
    assert.deepEqual(await h.storage.list(firstPrefix), []);
    assert.deepEqual(await packagesOf(h, file), [second.packageId]);
    const row = (await hlsRows(h, file.id))[0] as HlsRow;
    assert.equal(
      readHlsMetadata(row.metadata_json)?.packageId,
      second.packageId,
    );
    await referencedKeys(h.storage, row.storage_key);
    await h.testFiles.files.delete(file.id, h.ctx, { permanent: true });
    assert.deepEqual(
      await h.storage.list(hlsFilePrefix(file.tenant_id, file.id)),
      [],
    );
  } finally {
    await h.close();
  }
});

test(
  'TS segments with muxed audio, and silent sources, publish complete packages',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const h = await harness();
    try {
      const file = await uploadVideo(h, media.land);
      const spy = spyStorage(h.storage);
      const result = await publish(h, file, {
        storage: spy.storage,
        uploadPollMs: 50,
        options: {
          ...OPTIONS,
          renditions: [360],
          segmentFormat: 'ts',
          audio: 'muxed',
        },
      });
      const row = (await hlsRows(h, file.id))[0] as HlsRow;
      const prefix = hlsPackagePrefix(
        file.tenant_id,
        file.id,
        result.packageId,
      );
      const listed = await h.storage.list(prefix);
      const referenced = await referencedKeys(h.storage, row.storage_key);
      assert.deepEqual(
        [...referenced].sort(),
        listed.map((item) => item.key).sort(),
      );
      assert.ok(listed.every((item) => !item.key.endsWith('.mp4')));
      const segments = listed.filter((item) => isSegment(item.key));
      // 20 s in 2 s segments; the last TS segment is uploaded after exit.
      assert.ok(segments.length >= 9, `${segments.length} TS segments`);
      assert.ok(segments.every((item) => item.key.endsWith('.ts')));
      assert.deepEqual(
        new Set(spy.puts.filter((put) => isSegment(put.key)).map((p) => p.key)),
        new Set(segments.map((item) => item.key)),
        'every segment was uploaded exactly once',
      );
      assert.equal(
        spy.puts.filter((put) => isSegment(put.key)).length,
        segments.length,
      );
      const metadata = readHlsMetadata(row.metadata_json);
      assert.equal(metadata?.segmentFormat, 'ts');
      assert.equal(metadata?.audio, 'muxed');
      assert.equal(metadata?.segmentCount, segments.length);
      assert.match(await text(h.storage, row.storage_key), /#EXT-X-VERSION:6/);

      const silent = await uploadVideo(h, media.silent);
      const quiet = await publish(h, silent);
      const quietRow = (await hlsRows(h, silent.id))[0] as HlsRow;
      const quietMaster = await text(h.storage, quietRow.storage_key);
      assert.doesNotMatch(quietMaster, /#EXT-X-MEDIA/);
      assert.equal(readHlsMetadata(quietRow.metadata_json)?.audio, 'none');
      const quietPrefix = hlsPackagePrefix(
        silent.tenant_id,
        silent.id,
        quiet.packageId,
      );
      assert.deepEqual(
        (await referencedKeys(h.storage, quietRow.storage_key)).sort(),
        (await h.storage.list(quietPrefix)).map((item) => item.key).sort(),
      );
    } finally {
      await h.close();
    }
  },
);

/**
 * Two publishes of one file through two database connections (two worker
 * processes). The first holds its switch transaction open until the second
 * has started its own, so without the file-row lock both would insert a row.
 * SQLite shares one connection: node:sqlite waits for a busy lock
 * synchronously, which would block the first transaction in this process.
 */
async function raceTwoPublishes(
  overrides: Parameters<typeof createTestFiles>[0],
): Promise<void> {
  const h = await harness(overrides);
  const shared = h.sql.dialect === 'sqlite';
  const other = shared ? h.sql : await openBackend(h.testFiles.files.config);
  try {
    const file = await uploadVideo(h, media.land);
    let secondStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    const isSwitchInsert = (statement: string) =>
      /INSERT INTO variants/.test(statement) &&
      statement.includes('metadata_json');
    const isLiveCheck = (statement: string) =>
      /FROM files WHERE id = \? AND deleted_at IS NULL AND trashed_at IS NULL/.test(
        statement,
      );
    const holding: Sql = {
      ...h.sql,
      dialect: h.sql.dialect,
      get: (statement, params) => h.sql.get(statement, params),
      all: (statement, params) => h.sql.all(statement, params),
      exec: (statement) => h.sql.exec(statement),
      transaction: (fn) => h.sql.transaction(fn),
      close: () => h.sql.close(),
      async run(statement, params) {
        await h.sql.run(statement, params);
        if (isSwitchInsert(statement)) {
          // SQLite serializes writers in BEGIN IMMEDIATE, so do not wait forever.
          await Promise.race([
            started,
            new Promise((resolve) => setTimeout(resolve, 300)),
          ]);
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
      },
    };
    const second: Sql = {
      ...other,
      dialect: other.dialect,
      get(statement, params) {
        if (isLiveCheck(statement)) secondStarted();
        return other.get(statement, params);
      },
      all: (statement, params) => other.all(statement, params),
      run: (statement, params) => other.run(statement, params),
      exec: (statement) => other.exec(statement),
      transaction: (fn) => other.transaction(fn),
      close: () => other.close(),
    };
    // The second switch starts only once the first is inside its transaction.
    let firstInside: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => {
      firstInside = resolve;
    });
    const firstSql: Sql = {
      ...holding,
      get(statement, params) {
        if (isLiveCheck(statement)) firstInside();
        return holding.get(statement, params);
      },
    };
    const gated = spyStorage(h.storage, async (input) => {
      if (input.key.endsWith('/master.m3u8')) await inside;
    });
    const results = await Promise.all([
      publish(h, file, { sql: firstSql, recipeId: 'video-hls' }),
      publish(h, file, {
        sql: second,
        storage: gated.storage,
        recipeId: 'video-hls-alt',
      }),
    ]);
    const rows = await hlsRows(h, file.id);
    assert.equal(rows.length, 1, 'exactly one hls row');
    const live = readHlsMetadata(rows[0]?.metadata_json)?.packageId;
    assert.ok(
      results.some((result) => result.packageId === live),
      'the row points at one of the two packages',
    );
    assert.deepEqual(await packagesOf(h, file), [live]);
    const stored = new Set(
      (await h.storage.list(hlsFilePrefix(file.tenant_id, file.id))).map(
        (item) => item.key,
      ),
    );
    for (const key of await referencedKeys(
      h.storage,
      rows[0]?.storage_key ?? '',
    )) {
      assert.ok(stored.has(key), `${key} exists`);
    }
  } finally {
    if (!shared) await other.close();
    await h.close();
  }
}

test(
  'concurrent publishes of one file leave one row and one package (sqlite)',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    await raceTwoPublishes({});
  },
);

test(
  'concurrent publishes of one file leave one row and one package (postgres)',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const url = process.env.FILEVORA_POSTGRES_URL;
    if (!url) {
      t.skip('FILEVORA_POSTGRES_URL is not set');
      return;
    }
    const schema = `filevora_hls_race_${Date.now()}_${process.pid}`;
    try {
      await raceTwoPublishes({ database: { url, schema } } as Parameters<
        typeof createTestFiles
      >[0]);
    } finally {
      const cleanup = await openPostgres(url, 'public');
      try {
        await cleanup.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await cleanup.close();
      }
    }
  },
);

test(
  'concurrent publishes of one file leave one row and one package (mysql)',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const baseUrl = process.env.FILEVORA_MYSQL_URL;
    if (!baseUrl) {
      t.skip('FILEVORA_MYSQL_URL is not set');
      return;
    }
    const dbName = `filevora_hls_race_${Date.now()}_${process.pid}`;
    const parsed = new URL(baseUrl);
    parsed.pathname = `/${dbName}`;
    const admin = await openMysql(baseUrl);
    try {
      await admin.exec(`CREATE DATABASE \`${dbName}\``);
    } finally {
      await admin.close();
    }
    try {
      await raceTwoPublishes({
        database: { url: parsed.toString() },
      } as Parameters<typeof createTestFiles>[0]);
    } finally {
      const cleanup = await openMysql(baseUrl);
      try {
        await cleanup.exec(`DROP DATABASE IF EXISTS \`${dbName}\``);
      } finally {
        await cleanup.close();
      }
    }
  },
);

test(
  'the sweep never deletes the package the row points at, even with unreadable metadata',
  SLOW,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const h = await harness();
    try {
      const file = await uploadVideo(h, media.land);
      const current = await publish(h, file);
      await h.sql.run(
        `UPDATE variants SET metadata_json = ? WHERE file_id = ? AND name = 'hls'`,
        ['{not json', file.id],
      );
      const orphan = `${hlsFilePrefix(file.tenant_id, file.id)}hlp_orphan/seg_00000.m4s`;
      await h.storage.putObject({ key: orphan, body: Buffer.from('stale') });
      const swept = await sweepStaleHlsPackages({
        sql: h.sql,
        storage: h.storage,
        graceMs: 0,
      });
      assert.equal(swept.deletedPackages, 1);
      assert.deepEqual(await packagesOf(h, file), [current.packageId]);
      const row = (await hlsRows(h, file.id))[0] as HlsRow;
      await referencedKeys(h.storage, row.storage_key);
    } finally {
      await h.close();
    }
  },
);
