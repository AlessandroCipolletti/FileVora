import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Parser } from 'm3u8-parser';
import { FileSdkError } from '../dist/errors/error.js';
import { encodeHls, masterPlaylistFor } from '../dist/hls/encoder.js';
import { DEFAULT_HLS_BITRATES, type HlsOptions } from '../dist/hls/ladder.js';
import {
  parseMasterPlaylist,
  parseMediaPlaylist,
} from '../dist/hls/playlist.js';
import { type ProbeInfo, probeMedia } from '../dist/processors/ffmpeg.js';

const ENCODE_TIMEOUT = { timeout: 180_000 };

let root = '';
let available = false;
let rotatedAvailable = false;

function ffmpeg(args: string[]): void {
  const result = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-y', ...args],
    { encoding: 'utf8' },
  );
  if (result.status !== 0) {
    throw new Error(`ffmpeg failed: ${result.stderr}`);
  }
}

function lavfiVideo(size: string, rate: string): string[] {
  return [
    '-f',
    'lavfi',
    '-i',
    `testsrc2=size=${size}:rate=${rate}:duration=20`,
  ];
}

const SINE = ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=20'];
const H264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'];

before(() => {
  if (spawnSync('ffmpeg', ['-version']).status !== 0) return;
  if (spawnSync('ffprobe', ['-version']).status !== 0) return;
  root = mkdtempSync(path.join(tmpdir(), 'filevora-hls-encode-'));
  const at = (name: string) => path.join(root, name);
  ffmpeg([
    ...lavfiVideo('1280x720', '30'),
    ...SINE,
    '-shortest',
    ...H264,
    '-c:a',
    'aac',
    '-metadata',
    'title=filevora-private-title',
    at('land.mp4'),
  ]);
  // Coded landscape with a 90 degree display matrix, as phones record portrait.
  // `-display_rotation` needs FFmpeg 6.1+; older builds skip that one case.
  try {
    ffmpeg([
      '-display_rotation',
      '90',
      '-i',
      at('land.mp4'),
      '-c',
      'copy',
      at('rotated.mp4'),
    ]);
    rotatedAvailable = true;
  } catch {
    rotatedAvailable = false;
  }
  ffmpeg([
    ...lavfiVideo('720x1280', '25'),
    ...SINE,
    '-shortest',
    ...H264,
    '-c:a',
    'aac',
    at('portrait.mp4'),
  ]);
  ffmpeg([...lavfiVideo('1280x720', '30'), ...H264, at('silent.mp4')]);
  ffmpeg([
    ...lavfiVideo('1280x720', '30000/1001'),
    ...SINE,
    '-shortest',
    ...H264,
    '-c:a',
    'aac',
    at('ntsc.mp4'),
  ]);
  ffmpeg([...SINE, '-c:a', 'aac', at('voice.m4a')]);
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

function hlsOptions(overrides: Partial<HlsOptions> = {}): HlsOptions {
  return {
    renditions: [360, 720],
    segmentSeconds: 4,
    audio: 'shared',
    segmentFormat: 'fmp4',
    bitrates: { ...DEFAULT_HLS_BITRATES },
    ...overrides,
  };
}

async function probe(name: string): Promise<ProbeInfo> {
  return probeMedia('ffprobe', path.join(root, name), 15_000);
}

async function encode(
  name: string,
  label: string,
  overrides: Partial<HlsOptions> = {},
) {
  const source = path.join(root, name);
  const outDir = path.join(root, `out-${label}`);
  const probed = await probe(name);
  const plan = await encodeHls({
    ffmpeg: 'ffmpeg',
    source,
    outDir,
    probe: probed,
    options: hlsOptions(overrides),
    maxOutputHeight: 1080,
    timeoutMs: 170_000,
  });
  const ffmpegMaster = readFileSync(path.join(outDir, 'master.m3u8'), 'utf8');
  const parsed = parseMasterPlaylist(ffmpegMaster);
  const master = masterPlaylistFor(plan, ffmpegMaster);
  return { outDir, plan, parsed, master, manifest: parseM3u8(master) };
}

function parseM3u8(text: string) {
  const parser = new Parser();
  parser.push(text);
  parser.end();
  return parser.manifest;
}

function media(outDir: string, rendition: string) {
  const text = readFileSync(path.join(outDir, rendition, 'index.m3u8'), 'utf8');
  return { text, parsed: parseMediaPlaylist(text), manifest: parseM3u8(text) };
}

function ffprobeStream(file: string): {
  codec_name?: string;
  profile?: string;
  level?: number;
  width?: number;
  height?: number;
} {
  const result = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_streams',
      '-print_format',
      'json',
      file,
    ],
    { encoding: 'utf8' },
  );
  const parsed = JSON.parse(result.stdout) as {
    streams?: Array<{
      codec_name?: string;
      profile?: string;
      level?: number;
      width?: number;
      height?: number;
    }>;
  };
  return parsed.streams?.[0] ?? {};
}

function isCode(code: string) {
  return (error: unknown) =>
    error instanceof FileSdkError && error.code === code;
}

test(
  'fMP4 with shared audio produces a complete, aligned package',
  ENCODE_TIMEOUT,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const { outDir, plan, manifest, master } = await encode(
      'land.mp4',
      'shared',
    );
    assert.ok(existsSync(path.join(outDir, 'master.m3u8')));
    for (const dir of ['360p', '720p', 'audio']) {
      assert.ok(existsSync(path.join(outDir, dir, 'index.m3u8')), dir);
      assert.ok(existsSync(path.join(outDir, dir, 'seg_00000.m4s')), dir);
      const files = readdirSync(path.join(outDir, dir));
      assert.ok(
        files.some((file) => /^init(?:_\d+)?\.mp4$/.test(file)),
        `${dir} has an init segment`,
      );
      assert.equal(
        files.some((file) => file.endsWith('.tmp')),
        false,
        `${dir} has no temp files`,
      );
    }

    assert.match(master, /#EXT-X-INDEPENDENT-SEGMENTS/);
    assert.equal(manifest.playlists?.length, 2);
    assert.ok(manifest.mediaGroups?.AUDIO?.aud?.default?.uri);
    assert.deepEqual(
      (manifest.playlists ?? []).map((playlist) => playlist.attributes.CODECS),
      plan.renditions.map((rendition) => `${rendition.codecs},mp4a.40.2`),
    );
    for (const playlist of manifest.playlists ?? []) {
      assert.equal(playlist.attributes.AUDIO, 'aud');
      assert.equal(playlist.attributes['FRAME-RATE'], 30);
      assert.ok((playlist.attributes.BANDWIDTH ?? 0) > 0);
      assert.ok(Number(playlist.attributes['AVERAGE-BANDWIDTH'] ?? 0) > 0);
    }

    const lists: number[][] = [];
    for (const dir of ['360p', '720p', 'audio']) {
      const { parsed, manifest: mediaManifest } = media(outDir, dir);
      assert.equal(parsed.endList, true, dir);
      assert.equal(parsed.playlistType, 'VOD', dir);
      assert.ok(parsed.targetDuration <= 4, `${dir} target duration`);
      assert.ok(parsed.map, `${dir} has EXT-X-MAP`);
      assert.equal(mediaManifest.endList, true);
      assert.ok(parsed.segments.length >= 5, `${dir} segments`);
      if (dir === 'audio') {
        for (const segment of parsed.segments.slice(0, -1)) {
          assert.ok(Math.abs(segment.duration - 4) <= 0.1, 'audio drift');
        }
      } else {
        lists.push(parsed.segments.map((segment) => segment.duration));
      }
    }
    assert.deepEqual(
      lists[0],
      lists[1],
      'video renditions are keyframe-aligned',
    );

    for (const rendition of plan.renditions) {
      const { parsed } = media(outDir, rendition.name);
      const dir = path.join(outDir, rendition.name);
      const joined = path.join(root, `probe-${rendition.name}.mp4`);
      writeFileSync(
        joined,
        Buffer.concat([
          readFileSync(path.join(dir, parsed.map ?? '')),
          readFileSync(path.join(dir, parsed.segments[0]?.uri ?? '')),
        ]),
      );
      const stream = ffprobeStream(joined);
      assert.equal(stream.codec_name, 'h264');
      assert.equal(stream.profile, 'High');
      assert.equal(stream.level, Math.round(Number(rendition.level) * 10));
      assert.equal(stream.width, rendition.width);
      assert.equal(stream.height, rendition.height);
    }

    // Source tags must not reach public segments.
    for (const dir of ['360p', '720p', 'audio']) {
      for (const file of readdirSync(path.join(outDir, dir))) {
        if (!/\.(mp4|m4s)$/.test(file)) continue;
        assert.equal(
          readFileSync(path.join(outDir, dir, file)).includes(
            'filevora-private-title',
          ),
          false,
          `${dir}/${file} carries no source metadata`,
        );
      }
    }
  },
);

test(
  'portrait source labels renditions by the short side',
  ENCODE_TIMEOUT,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const { plan, manifest } = await encode('portrait.mp4', 'portrait');
    assert.deepEqual(
      plan.renditions.map((r) => `${r.name} ${r.width}x${r.height}`),
      ['360p 360x640', '720p 720x1280'],
    );
    const resolutions = (manifest.playlists ?? []).map(
      (p) =>
        `${p.attributes.RESOLUTION?.width}x${p.attributes.RESOLUTION?.height}`,
    );
    assert.deepEqual(resolutions, ['360x640', '720x1280']);
    for (const playlist of manifest.playlists ?? []) {
      assert.equal(playlist.attributes['FRAME-RATE'], 25);
    }
  },
);

test(
  'a rotated phone recording is encoded upright with a portrait ladder',
  ENCODE_TIMEOUT,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    if (!rotatedAvailable) {
      t.skip('this FFmpeg cannot write a display matrix');
      return;
    }
    const probed = await probe('rotated.mp4');
    assert.equal(probed.rotation, 90);
    const { outDir, plan, manifest } = await encode('rotated.mp4', 'rotated', {
      renditions: [360],
    });
    assert.deepEqual(
      plan.renditions.map((r) => `${r.name} ${r.width}x${r.height}`),
      ['360p 360x640'],
    );
    const resolution = manifest.playlists?.[0]?.attributes.RESOLUTION;
    assert.deepEqual(resolution, { width: 360, height: 640 });
    const { parsed } = media(outDir, '360p');
    const joined = path.join(root, 'probe-rotated.mp4');
    writeFileSync(
      joined,
      Buffer.concat([
        readFileSync(path.join(outDir, '360p', parsed.map ?? '')),
        readFileSync(path.join(outDir, '360p', parsed.segments[0]?.uri ?? '')),
      ]),
    );
    const stream = ffprobeStream(joined);
    assert.equal(stream.width, 360);
    assert.equal(stream.height, 640);
  },
);

test('a source without audio has no audio group', ENCODE_TIMEOUT, async (t) => {
  if (skipWithoutFfmpeg(t)) return;
  const { outDir, plan, manifest, master } = await encode(
    'silent.mp4',
    'silent',
  );
  assert.equal(plan.hasAudio, false);
  assert.equal(existsSync(path.join(outDir, 'audio')), false);
  assert.equal(master.includes('AUDIO='), false);
  assert.equal(master.includes('#EXT-X-MEDIA'), false);
  assert.equal(manifest.playlists?.length, 2);
  assert.deepEqual(
    (manifest.playlists ?? []).map((playlist) => playlist.attributes.CODECS),
    plan.renditions.map((rendition) => rendition.codecs),
  );
  for (const playlist of manifest.playlists ?? []) {
    assert.equal(playlist.attributes.AUDIO, undefined);
  }
});

test('NTSC frame rate is written as 29.970', ENCODE_TIMEOUT, async (t) => {
  if (skipWithoutFfmpeg(t)) return;
  const { master, plan } = await encode('ntsc.mp4', 'ntsc', {
    renditions: [360],
  });
  assert.ok(Math.abs(plan.frameRate - 29.97) < 0.01);
  assert.match(master, /FRAME-RATE=29\.970/);
});

test('MPEG-TS segments have no init segment', ENCODE_TIMEOUT, async (t) => {
  if (skipWithoutFfmpeg(t)) return;
  const { outDir, master } = await encode('land.mp4', 'ts', {
    segmentFormat: 'ts',
  });
  assert.match(master, /#EXT-X-VERSION:6/);
  for (const dir of ['360p', '720p', 'audio']) {
    const files = readdirSync(path.join(outDir, dir));
    assert.ok(files.includes('seg_00000.ts'), dir);
    assert.equal(
      files.some((file) => file.endsWith('.mp4') || file.endsWith('.m4s')),
      false,
      dir,
    );
    const { parsed, text } = media(outDir, dir);
    assert.equal(parsed.map, undefined);
    assert.equal(text.includes('#EXT-X-MAP'), false);
    assert.equal(parsed.endList, true);
  }
});

test('muxed audio puts AAC in every variant', ENCODE_TIMEOUT, async (t) => {
  if (skipWithoutFfmpeg(t)) return;
  const { outDir, manifest, master } = await encode('land.mp4', 'muxed', {
    audio: 'muxed',
  });
  assert.equal(existsSync(path.join(outDir, 'audio')), false);
  assert.equal(master.includes('#EXT-X-MEDIA'), false);
  assert.equal(manifest.playlists?.length, 2);
  for (const playlist of manifest.playlists ?? []) {
    assert.equal(playlist.attributes.AUDIO, undefined);
    assert.match(
      playlist.attributes.CODECS ?? '',
      /^avc1\.6400[0-9a-f]{2},mp4a\.40\.2$/,
    );
  }
});

test('an audio-only source is rejected before FFmpeg runs', async (t) => {
  if (skipWithoutFfmpeg(t)) return;
  const outDir = path.join(root, 'out-voice');
  const probed = await probe('voice.m4a');
  await assert.rejects(
    encodeHls({
      // A missing binary would surface FFMPEG_NOT_FOUND if FFmpeg were spawned.
      ffmpeg: path.join(root, 'no-such-ffmpeg'),
      source: path.join(root, 'voice.m4a'),
      outDir,
      probe: probed,
      options: hlsOptions(),
      maxOutputHeight: 1080,
      timeoutMs: 10_000,
    }),
    isCode('HLS_UNSUPPORTED_SOURCE'),
  );
  assert.equal(existsSync(outDir), false);
});

test(
  'progress is reported and abort cancels the encode',
  ENCODE_TIMEOUT,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const probed = await probe('land.mp4');
    const ratios: number[] = [];
    await encodeHls({
      ffmpeg: 'ffmpeg',
      source: path.join(root, 'land.mp4'),
      outDir: path.join(root, 'out-progress'),
      probe: probed,
      options: hlsOptions({ renditions: [360] }),
      maxOutputHeight: 1080,
      timeoutMs: 170_000,
      onProgress: (ratio) => ratios.push(ratio),
    });
    assert.ok(ratios.length > 0, 'progress reported');
    for (let index = 1; index < ratios.length; index += 1) {
      assert.ok((ratios[index] ?? 0) >= (ratios[index - 1] ?? 0), 'monotonic');
    }
    assert.ok((ratios.at(-1) ?? 0) >= 0.9, 'ends near completion');

    const controller = new AbortController();
    let pid = 0;
    await assert.rejects(
      encodeHls({
        ffmpeg: 'ffmpeg',
        source: path.join(root, 'land.mp4'),
        outDir: path.join(root, 'out-abort'),
        probe: probed,
        options: hlsOptions(),
        maxOutputHeight: 1080,
        timeoutMs: 170_000,
        signal: controller.signal,
        onPid: (value) => {
          pid = value;
        },
        onProgress: () => controller.abort(),
      }),
      isCode('CANCELLED'),
    );
    assert.ok(pid > 0, 'pid reported');

    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      encodeHls({
        ffmpeg: 'ffmpeg',
        source: path.join(root, 'land.mp4'),
        outDir: path.join(root, 'out-pre-aborted'),
        probe: probed,
        options: hlsOptions(),
        maxOutputHeight: 1080,
        timeoutMs: 170_000,
        signal: aborted.signal,
      }),
      isCode('CANCELLED'),
    );
  },
);

test(
  'a short timeout stops FFmpeg with PROCESSING_TIMEOUT',
  ENCODE_TIMEOUT,
  async (t) => {
    if (skipWithoutFfmpeg(t)) return;
    const probed = await probe('land.mp4');
    await assert.rejects(
      encodeHls({
        ffmpeg: 'ffmpeg',
        source: path.join(root, 'land.mp4'),
        outDir: path.join(root, 'out-timeout'),
        probe: probed,
        options: hlsOptions(),
        maxOutputHeight: 1080,
        timeoutMs: 50,
      }),
      isCode('PROCESSING_TIMEOUT'),
    );
  },
);
