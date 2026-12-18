import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before } from 'node:test';
import { Parser } from 'm3u8-parser';
import { hlsFilePrefix } from '../dist/hls/keys.js';
import type { HlsOptions } from '../dist/hls/ladder.js';
import {
  type PublishHlsInput,
  publishHlsPackage,
} from '../dist/hls/publish.js';
import { createId } from '../dist/ids.js';
import { openBackend } from '../dist/metadata/backend.js';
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

export {
  OPTIONS,
  SLOW,
  harness,
  hlsRows,
  media,
  packagesOf,
  parseM3u8,
  publish,
  referencedKeys,
  skipWithoutFfmpeg,
  spyStorage,
  text,
  uploadVideo,
};
export type { HlsRow };
