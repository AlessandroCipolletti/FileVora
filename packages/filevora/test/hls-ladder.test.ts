import assert from 'node:assert/strict';
import test from 'node:test';
import { Parser } from 'm3u8-parser';
import { FileSdkError } from '../dist/errors/error.js';
import { buildHlsArgs, masterPlaylistFor } from '../dist/hls/encoder.js';
import {
  DEFAULT_HLS_BITRATES,
  DEFAULT_HLS_RENDITIONS,
  displaySize,
  h264Level,
  type HlsOptions,
  planLadder,
  targetFrameRate,
} from '../dist/hls/ladder.js';
import {
  parseMasterPlaylist,
  parseMediaPlaylist,
  renderMasterPlaylist,
} from '../dist/hls/playlist.js';
import type { ProbeInfo } from '../dist/processors/ffmpeg.js';

function options(overrides: Partial<HlsOptions> = {}): HlsOptions {
  return {
    renditions: [...DEFAULT_HLS_RENDITIONS],
    segmentSeconds: 6,
    audio: 'shared',
    segmentFormat: 'fmp4',
    bitrates: { ...DEFAULT_HLS_BITRATES },
    ...overrides,
  };
}

function sizes(plan: Array<{ name: string; width: number; height: number }>) {
  return plan.map((r) => `${r.name} ${r.width}x${r.height}`);
}

function isUnsupported(error: unknown): boolean {
  return (
    error instanceof FileSdkError && error.code === 'HLS_UNSUPPORTED_SOURCE'
  );
}

const PROBE_1080: ProbeInfo = {
  durationMs: 20_000,
  width: 1920,
  height: 1080,
  videoCodec: 'h264',
  audioCodec: 'aac',
  frameRate: 30,
};

test('1920x1080 gets the default ladder with table bitrates', () => {
  const plan = planLadder(
    { width: 1920, height: 1080, maxOutputHeight: 1080 },
    options(),
  );
  assert.deepEqual(sizes(plan), [
    '360p 640x360',
    '480p 854x480',
    '720p 1280x720',
    '1080p 1920x1080',
  ]);
  assert.deepEqual(
    plan.map((r) => [r.videoBitrate, r.maxrate, r.bufsize]),
    [
      [800_000, 880_000, 1_600_000],
      [1_400_000, 1_540_000, 2_800_000],
      [2_800_000, 3_080_000, 5_600_000],
      [5_000_000, 5_500_000, 10_000_000],
    ],
  );
});

test('a 720p source is never upscaled', () => {
  const plan = planLadder(
    { width: 1280, height: 720, maxOutputHeight: 1080 },
    options(),
  );
  assert.deepEqual(sizes(plan), [
    '360p 640x360',
    '480p 854x480',
    '720p 1280x720',
  ]);
});

test('portrait labels use the short side, and rotation swaps the display size', () => {
  const portrait = planLadder(
    { width: 1080, height: 1920, maxOutputHeight: 1080 },
    options(),
  );
  const expected = [
    '360p 360x640',
    '480p 480x854',
    '720p 720x1280',
    '1080p 1080x1920',
  ];
  assert.deepEqual(sizes(portrait), expected);
  const rotated = planLadder(
    { width: 1920, height: 1080, rotation: 90, maxOutputHeight: 1080 },
    options(),
  );
  assert.deepEqual(sizes(rotated), expected);
  assert.deepEqual(displaySize({ width: 1920, height: 1080, rotation: 270 }), {
    width: 1080,
    height: 1920,
  });
  assert.deepEqual(displaySize({ width: 1920, height: 1080, rotation: 180 }), {
    width: 1920,
    height: 1080,
  });
});

test('maxOutputHeight caps the short side', () => {
  const plan = planLadder(
    { width: 1920, height: 1080, maxOutputHeight: 720 },
    options(),
  );
  assert.deepEqual(
    plan.map((r) => r.name),
    ['360p', '480p', '720p'],
  );
});

test('a source smaller than every rendition gets one rendition at its own size', () => {
  const plan = planLadder(
    { width: 320, height: 240, maxOutputHeight: 1080 },
    options(),
  );
  assert.deepEqual(sizes(plan), ['240p 320x240']);
  // Formula: 5 Mbps × (320×240)/(1920×1080) ≈ 185 kbps, clamped to 200 kbps.
  assert.equal(plan[0]?.videoBitrate, 200_000);
});

test('a source under 16 px on the short side is rejected', () => {
  assert.throws(
    () =>
      planLadder({ width: 10, height: 10, maxOutputHeight: 1080 }, options()),
    isUnsupported,
  );
  assert.throws(
    () =>
      planLadder({ width: 1920, height: 15, maxOutputHeight: 1080 }, options()),
    isUnsupported,
  );
});

test('odd source dimensions produce even outputs', () => {
  const plan = planLadder(
    { width: 1279, height: 719, maxOutputHeight: 1080 },
    options(),
  );
  assert.deepEqual(sizes(plan), ['360p 640x360', '480p 854x480']);
  for (const rendition of plan) {
    assert.equal(rendition.width % 2, 0);
    assert.equal(rendition.height % 2, 0);
  }
  const single = planLadder(
    { width: 301, height: 223, maxOutputHeight: 1080 },
    options(),
  );
  assert.equal(single.length, 1);
  assert.equal(single[0]?.short, 222);
  assert.equal((single[0]?.width ?? 1) % 2, 0);
});

test('bitrate overrides, the formula for other heights, and clamps', () => {
  const override = planLadder(
    { width: 1920, height: 1080, maxOutputHeight: 1080 },
    options({
      renditions: [720],
      bitrates: { ...DEFAULT_HLS_BITRATES, '720': 3_000_000 },
    }),
  );
  assert.equal(override[0]?.videoBitrate, 3_000_000);
  assert.equal(override[0]?.maxrate, 3_300_000);

  const custom = planLadder(
    { width: 1920, height: 1080, maxOutputHeight: 1080 },
    options({ renditions: [540], bitrates: {} }),
  );
  assert.deepEqual(sizes(custom), ['540p 960x540']);
  assert.equal(custom[0]?.videoBitrate, 1_250_000);
  assert.equal(custom[0]?.maxrate, 1_375_000);
  assert.equal(custom[0]?.bufsize, 2_500_000);

  const low = planLadder(
    { width: 1920, height: 1080, maxOutputHeight: 1080 },
    options({ renditions: [144], bitrates: {} }),
  );
  assert.equal(low[0]?.videoBitrate, 200_000);

  const high = planLadder(
    { width: 4096, height: 2160, maxOutputHeight: 2160 },
    options({ renditions: [2158], bitrates: {} }),
  );
  assert.deepEqual(sizes(high), ['2158p 4092x2158']);
  assert.equal(high[0]?.videoBitrate, 20_000_000);
});

test('each rendition gets the lowest broadly compatible H.264 level and its CODECS', () => {
  const at30 = planLadder(
    { width: 1920, height: 1080, frameRate: 30, maxOutputHeight: 1080 },
    options(),
  );
  assert.deepEqual(
    at30.map((r) => `${r.name} ${r.level} ${r.codecs}`),
    [
      '360p 3.0 avc1.64001e',
      '480p 3.1 avc1.64001f',
      '720p 3.1 avc1.64001f',
      '1080p 4.0 avc1.640028',
    ],
  );
  const at25 = planLadder(
    { width: 1920, height: 1080, frameRate: 25, maxOutputHeight: 1080 },
    options({ renditions: [480] }),
  );
  assert.equal(at25[0]?.level, '3.0');
  const at60 = planLadder(
    { width: 1920, height: 1080, frameRate: 59.94, maxOutputHeight: 1080 },
    options({ renditions: [720, 1080] }),
  );
  assert.deepEqual(
    at60.map((r) => r.level),
    ['3.2', '4.2'],
  );
  // Unknown fps is encoded at 30; above 60 at 60.
  const fast = planLadder(
    { width: 3840, height: 2160, frameRate: 120, maxOutputHeight: 2160 },
    options({ renditions: [1440, 2160] }),
  );
  assert.deepEqual(
    fast.map((r) => `${r.level} ${r.codecs}`),
    ['5.1 avc1.640033', '5.2 avc1.640034'],
  );
  // Portrait uses the same macroblock budget.
  const portrait = planLadder(
    { width: 1080, height: 1920, frameRate: 30, maxOutputHeight: 1080 },
    options({ renditions: [1080] }),
  );
  assert.equal(portrait[0]?.level, '4.0');
  // A high configured bitrate raises the level instead of breaking its limits.
  const rich = planLadder(
    { width: 1920, height: 1080, frameRate: 30, maxOutputHeight: 1080 },
    options({ renditions: [1080], bitrates: { '1080': 30_000_000 } }),
  );
  assert.equal(rich[0]?.level, '4.1');
});

test('h264Level checks frame size, macroblock rate, bitrate and CPB', () => {
  const base = { fps: 30, maxrate: 1_000_000, bufsize: 2_000_000 };
  assert.deepEqual(h264Level({ ...base, width: 320, height: 240 }), {
    name: '3.0',
    idc: 30,
  });
  assert.equal(
    h264Level({ ...base, width: 1280, height: 720, maxrate: 20_000_000 })?.name,
    '3.2',
  );
  assert.equal(
    h264Level({ ...base, width: 640, height: 360, bufsize: 15_000_000 })?.name,
    '3.1',
  );
  assert.equal(h264Level({ ...base, width: 8000, height: 2000 }), undefined);
});

test('a frame too large for any H.264 level is dropped or rejected', () => {
  const wide = planLadder(
    { width: 16000, height: 2000, maxOutputHeight: 2160 },
    options({ renditions: [360, 2000] }),
  );
  assert.deepEqual(sizes(wide), ['360p 2880x360']);
  assert.throws(
    () =>
      planLadder(
        { width: 16000, height: 2000, maxOutputHeight: 2160 },
        options({ renditions: [2000] }),
      ),
    isUnsupported,
  );
});

test('odd requested renditions still produce even frames', () => {
  const plan = planLadder(
    { width: 1920, height: 1080, maxOutputHeight: 1080 },
    options({ renditions: [361] }),
  );
  assert.deepEqual(sizes(plan), ['361p 640x360']);
});

test('targetFrameRate keeps 1..60 fps and forces unknown or high rates', () => {
  assert.deepEqual(targetFrameRate(undefined), { fps: 30, filter: 'fps=30' });
  assert.deepEqual(targetFrameRate(120), { fps: 60, filter: 'fps=60' });
  assert.deepEqual(targetFrameRate(30000 / 1001), { fps: 30000 / 1001 });
  assert.deepEqual(targetFrameRate(60), { fps: 60 });
});

function streamMap(args: string[]): string | undefined {
  const index = args.indexOf('-var_stream_map');
  return index >= 0 ? args[index + 1] : undefined;
}

function count(args: string[], value: string): number {
  return args.filter((arg) => arg === value).length;
}

test('buildHlsArgs: shared audio, 1080p source, default ladder', () => {
  const plan = buildHlsArgs({
    source: '/tmp/filevora-hls/source.mp4',
    outDir: '/tmp/filevora-hls/out',
    probe: PROBE_1080,
    options: options(),
    maxOutputHeight: 1080,
  });
  assert.equal(plan.renditions.length, 4);
  assert.equal(plan.hasAudio, true);
  assert.equal(plan.frameRate, 30);
  assert.equal(
    streamMap(plan.args),
    'v:0,agroup:aud,name:360p v:1,agroup:aud,name:480p v:2,agroup:aud,name:720p v:3,agroup:aud,name:1080p a:0,agroup:aud,name:audio,default:yes',
  );
  const filter = plan.args[plan.args.indexOf('-filter_complex') + 1];
  assert.equal(
    filter,
    '[0:v]split=4[s0][s1][s2][s3];[s0]scale=w=640:h=360:flags=bicubic,setsar=1[v0];[s1]scale=w=854:h=480:flags=bicubic,setsar=1[v1];[s2]scale=w=1280:h=720:flags=bicubic,setsar=1[v2];[s3]scale=w=1920:h=1080:flags=bicubic,setsar=1[v3]',
  );
  assert.equal(count(plan.args, '0:a:0'), 1);
  assert.equal(count(plan.args, '-progress'), 1);
  assert.equal(plan.args[plan.args.indexOf('-g') + 1], '180');
  assert.equal(plan.args[plan.args.indexOf('-keyint_min') + 1], '180');
  assert.equal(
    plan.args[plan.args.indexOf('-force_key_frames') + 1],
    'expr:gte(t,n_forced*6)',
  );
  assert.equal(plan.args.includes('-r'), false);
  assert.equal(plan.args[plan.args.indexOf('-b:v:3') + 1], '5000k');
  assert.equal(plan.args[plan.args.indexOf('-maxrate:v:3') + 1], '5500k');
  assert.equal(plan.args[plan.args.indexOf('-bufsize:v:3') + 1], '10000k');
  assert.deepEqual(
    [0, 1, 2, 3].map((i) => plan.args[plan.args.indexOf(`-level:v:${i}`) + 1]),
    ['3.0', '3.1', '3.1', '4.0'],
  );
  assert.equal(plan.args[plan.args.indexOf('-profile:v') + 1], 'high');
  assert.equal(plan.args[plan.args.indexOf('-map_metadata') + 1], '-1');
  assert.equal(plan.args[plan.args.indexOf('-map_chapters') + 1], '-1');
  assert.equal(plan.audio, 'shared');
  assert.equal(plan.segmentFormat, 'fmp4');
  assert.equal(plan.args.at(-1), '/tmp/filevora-hls/out/%v/index.m3u8');
  assert.ok(plan.args.includes('/tmp/filevora-hls/out/%v/seg_%05d.m4s'));
  for (const arg of plan.args) {
    assert.equal(typeof arg, 'string');
    assert.equal(arg.includes('\0'), false);
  }
  // The only path-like arguments are the server-generated ones.
  assert.equal(
    plan.args[plan.args.indexOf('-i') + 1],
    '/tmp/filevora-hls/source.mp4',
  );
});

test('buildHlsArgs: muxed, no-audio, TS, single rendition, and fps filter', () => {
  const muxed = buildHlsArgs({
    source: '/tmp/s.mp4',
    outDir: '/tmp/o',
    probe: { ...PROBE_1080, width: 1280, height: 720 },
    options: options({ renditions: [360, 720], audio: 'muxed' }),
    maxOutputHeight: 1080,
  });
  assert.equal(streamMap(muxed.args), 'v:0,a:0,name:360p v:1,a:1,name:720p');
  assert.equal(count(muxed.args, '0:a:0'), 2);

  const silentProbe: ProbeInfo = {
    durationMs: 20_000,
    width: 1280,
    height: 720,
    videoCodec: 'h264',
  };
  const silent = buildHlsArgs({
    source: '/tmp/s.mp4',
    outDir: '/tmp/o',
    probe: silentProbe,
    options: options({ renditions: [360, 720] }),
    maxOutputHeight: 1080,
  });
  assert.equal(streamMap(silent.args), 'v:0,name:360p v:1,name:720p');
  assert.equal(silent.args.includes('-c:a'), false);
  assert.equal(silent.hasAudio, false);

  const ts = buildHlsArgs({
    source: '/tmp/s.mp4',
    outDir: '/tmp/o',
    probe: PROBE_1080,
    options: options({ renditions: [360, 720], segmentFormat: 'ts' }),
    maxOutputHeight: 1080,
  });
  assert.equal(ts.args[ts.args.indexOf('-hls_segment_type') + 1], 'mpegts');
  assert.ok(ts.args.includes('/tmp/o/%v/seg_%05d.ts'));
  assert.equal(ts.args.includes('-hls_fmp4_init_filename'), false);

  const single = buildHlsArgs({
    source: '/tmp/s.mp4',
    outDir: '/tmp/o',
    probe: { ...PROBE_1080, frameRate: 120 },
    options: options({ renditions: [720], segmentSeconds: 4 }),
    maxOutputHeight: 1080,
  });
  assert.equal(
    single.args[single.args.indexOf('-filter_complex') + 1],
    '[0:v]fps=60,scale=w=1280:h=720:flags=bicubic,setsar=1[v0]',
  );
  assert.equal(single.args[single.args.indexOf('-r') + 1], '60');
  assert.equal(single.args[single.args.indexOf('-g') + 1], '240');
  assert.equal(single.frameRate, 60);

  const unknownFps = buildHlsArgs({
    source: '/tmp/s.mp4',
    outDir: '/tmp/o',
    probe: { durationMs: 5000, width: 640, height: 360, videoCodec: 'h264' },
    options: options({ renditions: [360, 720] }),
    maxOutputHeight: 1080,
  });
  assert.equal(
    unknownFps.args[unknownFps.args.indexOf('-filter_complex') + 1],
    '[0:v]fps=30,scale=w=640:h=360:flags=bicubic,setsar=1[v0]',
  );
});

test('buildHlsArgs rejects audio-only, empty, and unsafe inputs', () => {
  const base = {
    source: '/tmp/s.mp4',
    outDir: '/tmp/o',
    options: options(),
    maxOutputHeight: 1080,
  };
  assert.throws(
    () =>
      buildHlsArgs({
        ...base,
        probe: { durationMs: 5000, audioCodec: 'aac' },
      }),
    (error: unknown) =>
      isUnsupported(error) &&
      (error as Error).message === 'HLS output needs a video stream.',
  );
  assert.throws(
    () => buildHlsArgs({ ...base, probe: { durationMs: 5000 } }),
    isUnsupported,
  );
  assert.throws(
    () => buildHlsArgs({ ...base, probe: { ...PROBE_1080, durationMs: 0 } }),
    isUnsupported,
  );
  for (const unsafe of [
    { source: '-i' },
    { outDir: '-y' },
    { outDir: '/tmp/%d' },
  ]) {
    assert.throws(
      () => buildHlsArgs({ ...base, ...unsafe, probe: PROBE_1080 }),
      (error: unknown) =>
        error instanceof FileSdkError && error.code === 'INVALID_RECIPE',
    );
  }
  assert.throws(
    () =>
      buildHlsArgs({
        ...base,
        probe: PROBE_1080,
        options: options({ segmentSeconds: 11 }),
      }),
    (error: unknown) =>
      error instanceof FileSdkError && error.code === 'INVALID_RECIPE',
  );
});

const FFMPEG_MASTER = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_aud",NAME="audio_2",DEFAULT=YES,CHANNELS="2",URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=2805390,AVERAGE-BANDWIDTH=2760074,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="group_aud"
720p/index.m3u8

#EXT-X-STREAM-INF:BANDWIDTH=805156,AVERAGE-BANDWIDTH=790406,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2",AUDIO="group_aud"
360p/index.m3u8
`;

function parse(text: string) {
  const parser = new Parser();
  parser.push(text);
  parser.end();
  return parser.manifest;
}

test('renderMasterPlaylist rewrites the FFmpeg master into a stable, complete one', () => {
  const parsed = parseMasterPlaylist(FFMPEG_MASTER);
  assert.equal(parsed.variants.length, 2);
  assert.deepEqual(parsed.audio, {
    groupId: 'group_aud',
    uri: 'audio/index.m3u8',
    channels: '2',
  });
  assert.equal(parsed.variants[0]?.codecs, 'avc1.64001f,mp4a.40.2');

  const text = renderMasterPlaylist({ ...parsed, frameRate: 30000 / 1001 });
  assert.match(
    text,
    /^#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n/,
  );
  assert.match(text, /FRAME-RATE=29\.970/);
  assert.match(text, /NAME="default"/);

  const manifest = parse(text);
  assert.equal(manifest.independentSegments, true);
  const playlists = manifest.playlists ?? [];
  assert.deepEqual(
    playlists.map((p) => p.uri),
    ['360p/index.m3u8', '720p/index.m3u8'],
  );
  assert.deepEqual(
    playlists.map((p) => p.attributes.BANDWIDTH),
    [805156, 2805390],
  );
  for (const playlist of playlists) {
    assert.equal(playlist.attributes['FRAME-RATE'], 29.97);
    assert.equal(playlist.attributes.AUDIO, 'aud');
  }
  const audio = manifest.mediaGroups?.AUDIO?.aud?.default;
  assert.equal(audio?.uri, 'audio/index.m3u8');
  assert.equal(audio?.default, true);

  const ts = renderMasterPlaylist({
    variants: parsed.variants,
    frameRate: 25,
    segmentFormat: 'ts',
  });
  assert.match(ts, /#EXT-X-VERSION:6/);
  assert.equal(ts.includes('AUDIO='), false);
  assert.equal(ts.includes('#EXT-X-MEDIA'), false);
});

test('parseMediaPlaylist reads VOD media playlists', () => {
  const media = parseMediaPlaylist(`#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MAP:URI="init_0.mp4"
#EXTINF:4.000000,
seg_00000.m4s
#EXTINF:2.000000,
seg_00001.m4s
#EXT-X-ENDLIST
`);
  assert.deepEqual(media, {
    targetDuration: 4,
    segments: [
      { uri: 'seg_00000.m4s', duration: 4 },
      { uri: 'seg_00001.m4s', duration: 2 },
    ],
    map: 'init_0.mp4',
    endList: true,
    playlistType: 'VOD',
  });
});

const FFMPEG_MASTER_NO_CODECS = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-STREAM-INF:BANDWIDTH=2805390,RESOLUTION=1280x720
720p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=805156
360p/index.m3u8
`;

test('masterPlaylistFor always writes CODECS and keeps measured bandwidth', () => {
  const base = {
    source: '/tmp/s.mp4',
    outDir: '/tmp/o',
    maxOutputHeight: 1080,
  };
  const shared = buildHlsArgs({
    ...base,
    probe: PROBE_1080,
    options: options({ renditions: [360, 720] }),
  });
  // FFmpeg's own CODECS win when present.
  const kept = parse(masterPlaylistFor(shared, FFMPEG_MASTER));
  assert.deepEqual(
    (kept.playlists ?? []).map((p) => p.attributes.CODECS),
    ['avc1.64001e,mp4a.40.2', 'avc1.64001f,mp4a.40.2'],
  );

  // Older FFmpeg without CODECS, RESOLUTION, or the EXT-X-MEDIA line.
  const filledText = masterPlaylistFor(shared, FFMPEG_MASTER_NO_CODECS);
  const filled = parse(filledText);
  assert.deepEqual(
    (filled.playlists ?? []).map((p) => [
      p.uri,
      p.attributes.BANDWIDTH,
      p.attributes.CODECS,
      `${p.attributes.RESOLUTION?.width}x${p.attributes.RESOLUTION?.height}`,
      p.attributes.AUDIO,
    ]),
    [
      ['360p/index.m3u8', 805156, 'avc1.64001e,mp4a.40.2', '640x360', 'aud'],
      ['720p/index.m3u8', 2805390, 'avc1.64001f,mp4a.40.2', '1280x720', 'aud'],
    ],
  );
  assert.equal(
    filled.mediaGroups?.AUDIO?.aud?.default?.uri,
    'audio/index.m3u8',
  );

  const silent = buildHlsArgs({
    ...base,
    probe: { durationMs: 5000, width: 1280, height: 720, frameRate: 25 },
    options: options({ renditions: [360, 720] }),
  });
  const silentText = masterPlaylistFor(silent, FFMPEG_MASTER_NO_CODECS);
  assert.equal(silentText.includes('mp4a'), false);
  assert.equal(silentText.includes('#EXT-X-MEDIA'), false);
  assert.match(silentText, /CODECS="avc1\.64001e"/);

  const muxed = buildHlsArgs({
    ...base,
    probe: PROBE_1080,
    options: options({ renditions: [360, 720], audio: 'muxed' }),
  });
  const muxedText = masterPlaylistFor(muxed, FFMPEG_MASTER_NO_CODECS);
  assert.equal(muxedText.includes('#EXT-X-MEDIA'), false);
  assert.equal(muxedText.includes('AUDIO='), false);
  assert.match(muxedText, /CODECS="avc1\.64001f,mp4a\.40\.2"/);

  const ts = buildHlsArgs({
    ...base,
    probe: PROBE_1080,
    options: options({ renditions: [360, 720], segmentFormat: 'ts' }),
  });
  assert.match(masterPlaylistFor(ts, FFMPEG_MASTER), /#EXT-X-VERSION:6/);

  // A master missing a planned rendition is an FFmpeg failure, not a package.
  const full = buildHlsArgs({
    ...base,
    probe: PROBE_1080,
    options: options(),
  });
  assert.throws(
    () => masterPlaylistFor(full, FFMPEG_MASTER),
    (error: unknown) =>
      error instanceof FileSdkError && error.code === 'FFMPEG_FAILED',
  );
});
