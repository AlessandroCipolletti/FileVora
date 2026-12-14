/**
 * Step 07 of HLS output (experimental, ADR 0030): doctor checks `ffmpeg-hls`
 * and `hls-limits`, CLI `hls inspect` and `reprocess --preset`, and the
 * read-only MCP tool `get_hls_info`.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { runCli } from '../dist/cli/main.js';
import type { FilesOptions } from '../dist/config/schema.js';
import { runDoctor } from '../dist/diagnostics/doctor.js';
import { MCP_TOOL_SPECS } from '../dist/mcp/catalog.js';
import { handleMcpMessage } from '../dist/mcp/stdio.js';
import { migrate } from '../dist/metadata/migrate.js';
import { openPostgres } from '../dist/metadata/postgres-sql.js';
import { probeFfmpegHlsSupport } from '../dist/processors/ffmpeg.js';
import { createFiles, type Files } from '../dist/server/index.js';
import { startS3Emulator } from '../dist/storage/s3-emulator.js';
import type { FileRecord } from '../dist/types/index.js';
import { startLocalStack, TEST_REDIS_URL } from './local-stack.ts';
import { schemaIssues } from './mcp-helpers.ts';

const SLOW = { timeout: 300_000 };
const principal = { id: 'user-hls-cli', tenantId: 'tenant-hls-cli' };
const ctx = { principal };

let root = '';
let available = false;
let clip = '';

before(() => {
  root = mkdtempSync(path.join(tmpdir(), 'filevora-hls-doctor-'));
  if (spawnSync('ffmpeg', ['-version']).status !== 0) return;
  if (spawnSync('ffprobe', ['-version']).status !== 0) return;
  clip = path.join(root, 'clip.mp4');
  const made = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=30:duration=10',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=10',
      '-shortest',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      clip,
    ],
    { encoding: 'utf8' },
  );
  available = made.status === 0;
});

after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

const FULL = {
  version: 'ffmpeg version 7.1.1 Copyright (c) 2000-2025 the FFmpeg developers',
  muxers: [
    'Formats:',
    ' .E. = Muxing supported',
    ' ---',
    '  E  hds             HDS Muxer',
    '  E  hls             Apple HTTP Live Streaming',
  ].join('\n'),
  hlsHelp: [
    'Muxer hls [Apple HTTP Live Streaming]:',
    '  -hls_segment_type  <int>        E.......... set hls segment files type (from 0 to 1) (default mpegts)',
    '     mpegts          0            E.......... make segment file to mpegts files in m3u8',
    '     fmp4            1            E.......... make segment file to fragment mp4 files in m3u8',
    '  -hls_fmp4_init_filename <string>     E.......... set fragment mp4 file init filename (default "init.mp4")',
  ].join('\n'),
  encoders: [
    ' V....D libwebp              libwebp WebP image (codec webp)',
    ' V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)',
    ' A....D aac                  AAC (Advanced Audio Coding)',
  ].join('\n'),
};

/** A shell script answering the four probes with canned text. No binary is downloaded. */
function fakeFfmpeg(name: string, parts: Partial<typeof FULL>): string {
  const canned = { ...FULL, ...parts };
  const dir = path.join(root, name);
  const write = (file: string, text: string) => {
    writeFileSync(path.join(dir, file), `${text}\n`);
    return path.join(dir, file);
  };
  mkdirSync(dir, { recursive: true });
  const files = {
    version: write('version.txt', canned.version),
    muxers: write('muxers.txt', canned.muxers),
    hls: write('hls.txt', canned.hlsHelp),
    encoders: write('encoders.txt', canned.encoders),
  };
  const script = path.join(dir, 'ffmpeg');
  writeFileSync(
    script,
    [
      '#!/bin/sh',
      'case "$*" in',
      `  *muxer=hls*) cat '${files.hls}' ;;`,
      `  *-muxers*) cat '${files.muxers}' ;;`,
      `  *-encoders*) cat '${files.encoders}' ;;`,
      `  *-version*) cat '${files.version}' ;;`,
      'esac',
      'exit 0',
      '',
    ].join('\n'),
  );
  chmodSync(script, 0o755);
  return script;
}

async function doctorWith(
  overrides: FilesOptions,
): Promise<Awaited<ReturnType<typeof runDoctor>>> {
  const dir = mkdtempSync(path.join(root, 'doctor-'));
  const emulator = await startS3Emulator({
    bucket: 'filevora-test',
    secret: 'test-secret-value',
  });
  try {
    return await runDoctor({
      env: 'test',
      database: overrides.database ?? {
        url: `sqlite://${path.join(dir, 'meta.sqlite')}`,
      },
      storage: {
        s3: {
          endpoint: emulator.url,
          region: 'us-east-1',
          bucket: 'filevora-test',
          accessKeyId: 'test',
          secretAccessKey: 'test-secret-value',
          forcePathStyle: true,
        },
      },
      queue: { redisUrl: TEST_REDIS_URL, ...overrides.queue },
      ...(overrides.processing ? { processing: overrides.processing } : {}),
      ...(overrides.hls ? { hls: overrides.hls } : {}),
    });
  } finally {
    await emulator.close();
  }
}

function check(
  report: Awaited<ReturnType<typeof runDoctor>>,
  id: string,
): Awaited<ReturnType<typeof runDoctor>>['checks'][number] | undefined {
  return report.checks.find((item) => item.id === id);
}

test('probeFfmpegHlsSupport reads the muxer, fMP4, encoder, and version lines', async () => {
  const full = await probeFfmpegHlsSupport(fakeFfmpeg('probe-full', {}));
  assert.deepEqual(full, {
    hlsMuxer: true,
    fmp4: true,
    libx264: true,
    aac: true,
    version: '7.1',
    versionOk: true,
  });
  // A cached -encoders list is used instead of running the binary again.
  const cached = await probeFfmpegHlsSupport(
    fakeFfmpeg('probe-cached', {}),
    ' A....D aac   AAC\n',
  );
  assert.equal(cached.libx264, false);
  assert.equal(cached.aac, true);
  // aac_at alone is not the native aac encoder; hds is not hls.
  const lookalikes = await probeFfmpegHlsSupport(
    fakeFfmpeg('probe-lookalike', {
      muxers: '  E  hds             HDS Muxer',
      encoders: ' A..... aac_at   aac (AudioToolbox)\n V....D libx264rgb  RGB',
    }),
  );
  assert.equal(lookalikes.hlsMuxer, false);
  assert.equal(lookalikes.aac, false);
  assert.equal(lookalikes.libx264, false);
  // Git snapshots have no release number: the version gate does not warn.
  const snapshot = await probeFfmpegHlsSupport(
    fakeFfmpeg('probe-snapshot', {
      version: 'ffmpeg version N-118000-g1234abcd Copyright',
    }),
  );
  assert.equal(snapshot.version, null);
  assert.equal(snapshot.versionOk, true);
  // Release numbers as real builds print them: distro, static, tag, Windows builds.
  const releases: Array<[string, string, boolean]> = [
    ['ffmpeg version 6.1.1-3ubuntu5 Copyright (c) 2000-2023', '6.1', true],
    ['ffmpeg version 4.2.7-0ubuntu0.1 Copyright (c) 2000-2022', '4.2', true],
    ['ffmpeg version 5.1.6-0+deb12u1 Copyright (c) 2000-2024', '5.1', true],
    ['ffmpeg version n7.0 Copyright (c) 2000-2024', '7.0', true],
    [
      'ffmpeg version 7.0.2-static https://johnvansickle.com/ffmpeg/  Copyright',
      '7.0',
      true,
    ],
    ['ffmpeg version 7.1-full_build-www.gyan.dev Copyright', '7.1', true],
    ['ffmpeg version 3.4.13 Copyright (c) 2000-2023', '3.4', false],
  ];
  for (const [line, version, versionOk] of releases) {
    const parsed = await probeFfmpegHlsSupport(
      fakeFfmpeg(`probe-${version}-${String(versionOk)}`, { version: line }),
    );
    assert.deepEqual(
      [parsed.version, parsed.versionOk],
      [version, versionOk],
      line,
    );
  }
  // Without a release number, libavformat decides (4.2 shipped 58.29).
  const dated = await probeFfmpegHlsSupport(
    fakeFfmpeg('probe-dated', {
      version: [
        'ffmpeg version 2024-12-04-git-2f95bc3cb3-full_build-www.gyan.dev Copyright',
        'libavformat    61.  9.100 / 61.  9.100',
      ].join('\n'),
    }),
  );
  assert.deepEqual([dated.version, dated.versionOk], [null, true]);
  const oldSnapshot = await probeFfmpegHlsSupport(
    fakeFfmpeg('probe-old-snapshot', {
      version: [
        'ffmpeg version N-93000-g0123abcd Copyright',
        'libavformat    58. 20.100 / 58. 20.100',
      ].join('\n'),
    }),
  );
  assert.deepEqual([oldSnapshot.version, oldSnapshot.versionOk], [null, false]);
  const missing = await probeFfmpegHlsSupport(path.join(root, 'no-ffmpeg'));
  assert.deepEqual(
    [missing.hlsMuxer, missing.fmp4, missing.libx264, missing.aac],
    [false, false, false, false],
  );
});

test('13 doctor ffmpeg-hls passes with full support and warns on gaps (fake FFmpeg)', async () => {
  const pass = await doctorWith({
    processing: { ffmpegPath: fakeFfmpeg('full', {}) },
  });
  const ok = check(pass, 'ffmpeg-hls');
  assert.equal(ok?.status, 'pass', JSON.stringify(ok));
  assert.equal(ok?.required, false);
  assert.equal(ok?.code, 'OK');

  const noX264 = await doctorWith({
    processing: {
      ffmpegPath: fakeFfmpeg('no-x264', {
        encoders: ' A....D aac                  AAC (Advanced Audio Coding)',
      }),
    },
  });
  const x264 = check(noX264, 'ffmpeg-hls');
  assert.equal(x264?.status, 'warn');
  assert.equal(x264?.code, 'DOCTOR_FFMPEG_HLS');
  assert.equal(x264?.required, false);
  assert.match(x264?.message ?? '', /libx264/);
  assert.doesNotMatch(x264?.message ?? '', /fMP4/);
  assert.match(x264?.explanation ?? '', /hls muxer with fMP4 segments/);
  assert.match(x264?.fix ?? '', /FFmpeg 4\.2 or newer is required/);
  // The HLS warning does not change report.ok.
  assert.equal(noX264.ok, pass.ok);

  const noFmp4 = await doctorWith({
    processing: {
      ffmpegPath: fakeFfmpeg('no-fmp4', {
        hlsHelp: [
          'Muxer hls [Apple HTTP Live Streaming]:',
          '  -hls_segment_type  <int>        E.......... set hls segment files type (default mpegts)',
          '     mpegts          0            E.......... make segment file to mpegts files in m3u8',
        ].join('\n'),
      }),
    },
  });
  const fmp4 = check(noFmp4, 'ffmpeg-hls');
  assert.equal(fmp4?.status, 'warn');
  assert.equal(fmp4?.code, 'DOCTOR_FFMPEG_HLS');
  assert.match(fmp4?.message ?? '', /fMP4/);
  assert.doesNotMatch(fmp4?.message ?? '', /libx264/);

  const old = await doctorWith({
    processing: {
      ffmpegPath: fakeFfmpeg('old', {
        version: 'ffmpeg version 4.1.11 Copyright (c) 2000-2023',
      }),
    },
  });
  const tooOld = check(old, 'ffmpeg-hls');
  assert.equal(tooOld?.status, 'warn');
  assert.match(tooOld?.message ?? '', /4\.2 or newer \(found 4\.1\)/);

  const snapshot = await doctorWith({
    processing: {
      ffmpegPath: fakeFfmpeg('old-snapshot', {
        version: 'ffmpeg version N-93000-g0123abcd\nlibavformat    58. 20.100',
      }),
    },
  });
  assert.match(
    check(snapshot, 'ffmpeg-hls')?.message ?? '',
    /4\.2 or newer \(found an older libavformat\)/,
  );

  // No ffmpeg-hls check when the ffmpeg binary itself is missing.
  const none = await doctorWith({
    processing: { ffmpegPath: path.join(root, 'missing-ffmpeg') },
  });
  assert.equal(check(none, 'ffmpeg')?.status, 'fail');
  assert.equal(check(none, 'ffmpeg-hls'), undefined);
});

test(
  'doctor gives up on an ffmpeg that never answers',
  { timeout: 60_000 },
  async () => {
    // `-version` hangs; `exec` lets the 10 s spawn timeout kill the sleep itself.
    const dir = mkdtempSync(path.join(root, 'hang-'));
    const script = path.join(dir, 'ffmpeg');
    writeFileSync(
      script,
      [
        '#!/bin/sh',
        'case "$*" in',
        '  *-version*) exec sleep 120 ;;',
        'esac',
        'exit 0',
        '',
      ].join('\n'),
    );
    chmodSync(script, 0o755);
    const started = Date.now();
    const report = await doctorWith({ processing: { ffmpegPath: script } });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 30_000, `doctor returned after ${elapsed} ms`);
    const ffmpeg = check(report, 'ffmpeg');
    assert.equal(ffmpeg?.status, 'fail', JSON.stringify(ffmpeg));
    assert.equal(ffmpeg?.code, 'DOCTOR_FFMPEG_MISSING');
    assert.equal(ffmpeg?.required, false);
    // Without a working ffmpeg the HLS probe is skipped, not hung on.
    assert.equal(check(report, 'ffmpeg-hls'), undefined);
  },
);

test('doctor ffmpeg-hls passes with the real FFmpeg', async (t) => {
  if (!available) {
    t.skip('ffmpeg and ffprobe are not available');
    return;
  }
  const report = await doctorWith({});
  const real = check(report, 'ffmpeg-hls');
  assert.equal(real?.status, 'pass', JSON.stringify(real));
});

test('13 doctor hls-limits warns when the job timeout is too short for the ladder', async () => {
  const tight = await doctorWith({
    processing: { videoMaxDurationSeconds: 7200 },
    queue: { timeoutSeconds: 3600 },
  });
  const warn = check(tight, 'hls-limits');
  assert.equal(warn?.status, 'warn');
  assert.equal(warn?.required, false);
  assert.equal(warn?.code, 'DOCTOR_HLS_LIMITS');
  assert.match(warn?.message ?? '', /7200s video/);
  assert.match(warn?.message ?? '', /360p\/480p\/720p\/1080p ladder/);
  assert.match(warn?.explanation ?? '', /FILEVORA_JOB_TIMEOUT_SECONDS/);
  assert.match(warn?.explanation ?? '', /FILEVORA_VIDEO_MAX_DURATION_SECONDS/);
  // Default ladder: (360² + 480² + 720² + 1080²) / 1080² ≈ 1.75 × the duration.
  const estimate = Math.ceil(
    (7200 * (360 ** 2 + 480 ** 2 + 720 ** 2 + 1080 ** 2)) / 1080 ** 2,
  );
  assert.match(warn?.message ?? '', new RegExp(`about ${estimate}s`));
  assert.match(warn?.fix ?? '', new RegExp(`at least ${estimate}`));

  // A duration shorter than the timeout can still be too long for a 4-rung ladder.
  const close = await doctorWith({
    processing: { videoMaxDurationSeconds: 3000 },
    queue: { timeoutSeconds: 3600 },
  });
  assert.equal(check(close, 'hls-limits')?.status, 'warn');
  // A smaller ladder fits: one 360p rung counts as 0.5 × the duration (floor).
  const small = await doctorWith({
    processing: { videoMaxDurationSeconds: 3000 },
    queue: { timeoutSeconds: 3600 },
    hls: { defaultRenditions: [360] },
  });
  const smallCheck = check(small, 'hls-limits');
  assert.equal(smallCheck?.status, 'pass', JSON.stringify(smallCheck));
  assert.match(smallCheck?.message ?? '', /estimated 1500s/);
  // Rungs above FILEVORA_VIDEO_MAX_OUTPUT_HEIGHT are never encoded.
  const capped = await doctorWith({
    processing: { videoMaxDurationSeconds: 3000, videoMaxOutputHeight: 720 },
    queue: { timeoutSeconds: 3600 },
  });
  const cappedCheck = check(capped, 'hls-limits');
  assert.equal(cappedCheck?.status, 'pass', JSON.stringify(cappedCheck));
  assert.match(cappedCheck?.message ?? '', /360p\/480p\/720p ladder/);

  const defaults = await doctorWith({});
  const pass = check(defaults, 'hls-limits');
  assert.equal(pass?.status, 'pass');
  assert.equal(pass?.code, 'OK');
});

test('doctor hls-schema warns until filevora migrate adds metadata_json', async (t) => {
  // SQLite: the doctor migrates, so the column is always there.
  const sqlite = check(await doctorWith({}), 'hls-schema');
  assert.equal(sqlite?.status, 'pass', JSON.stringify(sqlite));
  assert.equal(sqlite?.code, 'OK');

  const url = process.env.FILEVORA_POSTGRES_URL;
  if (!url) {
    t.skip('FILEVORA_POSTGRES_URL is not set');
    return;
  }
  // A 1.3 schema: migrated, minus the 1.4.0 column, and no auto-migrate.
  const schema = `filevora_doctor_hls_${Date.now()}_${process.pid}`;
  const setup = await openPostgres(url, schema);
  try {
    await migrate(setup, 'postgres');
    await setup.exec(
      'ALTER TABLE filevora_asset_versions DROP COLUMN metadata_json',
    );
  } finally {
    await setup.close();
  }
  try {
    const old = await doctorWith({
      database: { url, schema, autoMigrate: false },
    });
    assert.equal(check(old, 'metadata')?.status, 'pass');
    const warn = check(old, 'hls-schema');
    assert.equal(warn?.status, 'warn', JSON.stringify(warn));
    assert.equal(warn?.required, false);
    assert.equal(warn?.code, 'DOCTOR_HLS_SCHEMA');
    assert.match(warn?.message ?? '', /metadata_json is missing/);
    assert.match(warn?.explanation ?? '', /INVALID_CONFIG/);
    assert.match(warn?.fix ?? '', /filevora migrate/);
    assert.doesNotMatch(JSON.stringify(old), /filevora:filevora@/);

    const migrated = await doctorWith({ database: { url, schema } });
    assert.equal(check(migrated, 'hls-schema')?.status, 'pass');
  } finally {
    const cleanup = await openPostgres(url, 'public');
    try {
      await cleanup.exec(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await cleanup.close();
    }
  }
});

test('reprocess and hls inspect reject bad arguments before opening anything', async () => {
  const env = {};
  const both = await cli(
    ['reprocess', 'file_x', '--tenant', 't', '--only-failed', '--all-versions'],
    env,
  );
  assert.equal(both.code, 2);
  assert.match(both.stderr, /--only-failed or --all-versions, not both/);
  const noFile = await cli(['reprocess', '--tenant', 't'], env);
  assert.equal(noFile.code, 2);
  assert.match(noFile.stderr, /requires <fileId>/);
  const tenantFlag = await cli(
    ['reprocess', 'file_x', '--tenant', '--json'],
    env,
  );
  assert.equal(tenantFlag.code, 2);
  const presetFlag = await cli(
    ['reprocess', 'file_x', '--tenant', 't', '--preset', '--describe'],
    env,
  );
  assert.equal(presetFlag.code, 2);
  assert.match(presetFlag.stderr, /--preset requires a preset name/);
  const inspectTenant = await cli(
    ['hls', 'inspect', 'file_x', '--tenant'],
    env,
  );
  assert.equal(inspectTenant.code, 2);
  const noSub = await cli(['hls'], env);
  assert.equal(noSub.code, 2);
  assert.match(noSub.stderr, /Unknown hls command\. Use inspect\./);
});

async function upload(
  files: Files,
  file: string,
  preset: string,
): Promise<FileRecord> {
  const body = new Uint8Array(readFileSync(file));
  const session = await files.createUpload(
    {
      filename: path.basename(file),
      mimeType: 'video/mp4',
      bytes: body.byteLength,
      preset,
    },
    ctx,
  );
  for (let part = 1; part <= session.partCount; part += 1) {
    const start = (part - 1) * session.partSize;
    await files.writePart(
      session.id,
      part,
      body.subarray(start, start + session.partSize),
      ctx,
    );
  }
  return files.completeUpload(session.id, {}, ctx);
}

async function cli(
  argv: string[],
  env: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(argv, env, {
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { code, stdout: stdout.join(''), stderr: stderr.join('') };
}

interface SchemaNode {
  title?: string;
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, SchemaNode>;
  additionalProperties?: boolean;
  items?: SchemaNode;
  minimum?: number;
  minLength?: number;
  $ref?: string;
}

function cliSchemaBranches(): SchemaNode[] {
  const schema = JSON.parse(
    readFileSync(
      new URL('../schemas/cli-output.schema.json', import.meta.url),
      'utf8',
    ),
  ) as { oneOf: SchemaNode[] };
  return schema.oneOf;
}

/** Errors for `value` against the JSON Schema keywords the CLI output schema uses ($ref is not followed). */
function schemaErrors(node: SchemaNode, value: unknown, at = '$'): string[] {
  const errors: string[] = [];
  const kind =
    value === null
      ? 'null'
      : Array.isArray(value)
        ? 'array'
        : Number.isInteger(value)
          ? 'integer'
          : typeof value;
  if (node.type !== undefined) {
    const types = Array.isArray(node.type) ? node.type : [node.type];
    const ok = types.some(
      (type) => type === kind || (type === 'number' && kind === 'integer'),
    );
    if (!ok) return [`${at}: ${kind} is not ${types.join('|')}`];
  }
  if ('const' in node && node.const !== value) errors.push(`${at}: not const`);
  if (node.enum && !node.enum.includes(value))
    errors.push(`${at}: not in enum`);
  if (typeof value === 'number' && node.minimum !== undefined) {
    if (value < node.minimum) errors.push(`${at}: below minimum`);
  }
  if (typeof value === 'string' && node.minLength !== undefined) {
    if (value.length < node.minLength) errors.push(`${at}: too short`);
  }
  if (kind === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of node.required ?? []) {
      if (!(key in record)) errors.push(`${at}.${key}: missing`);
    }
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      if (key in record) {
        errors.push(...schemaErrors(child, record[key], `${at}.${key}`));
      }
    }
  }
  if (kind === 'array' && node.items) {
    (value as unknown[]).forEach((item, index) => {
      errors.push(...schemaErrors(node.items!, item, `${at}[${index}]`));
    });
  }
  return errors;
}

test(
  'CLI reprocess --preset video-hls, hls inspect, and MCP get_hls_info',
  SLOW,
  async (t) => {
    if (!available) {
      t.skip('ffmpeg and ffprobe are not available');
      return;
    }
    const dir = mkdtempSync(path.join(root, 'cli-'));
    const dbPath = path.join(dir, 'meta.sqlite');
    const stack = await startLocalStack(dir, {
      hls: { defaultRenditions: [240], segmentSeconds: 2 },
    });
    try {
      const uploaded = await upload(stack.files, clip, 'media-library');
      assert.equal(uploaded.processingState, 'ready');
      // Release the SQLite lock so the CLI can open the same file.
      await stack.files.close();

      const env: Record<string, string> = {
        FILEVORA_ENV: 'test',
        FILEVORA_DATABASE_URL: `sqlite://${dbPath}`,
        REDIS_URL: TEST_REDIS_URL,
        FILEVORA_S3_ENDPOINT: stack.emulatorUrl,
        FILEVORA_S3_BUCKET: 'filevora-test',
        FILEVORA_S3_REGION: 'us-east-1',
        FILEVORA_S3_ACCESS_KEY_ID: 'test',
        FILEVORA_S3_SECRET_ACCESS_KEY: 'test-secret-value',
        FILEVORA_S3_FORCE_PATH_STYLE: 'true',
        FILEVORA_SIGNING_SECRET: 'test-signing-secret-value',
        FILEVORA_PROCESSING_MODE: 'sync',
        FILEVORA_WORKER_AUTOSPAWN: 'false',
        FILEVORA_HLS_RENDITIONS: '240',
        FILEVORA_HLS_SEGMENT_SECONDS: '2',
      };
      const tenant = principal.tenantId;

      // No package yet: NOT_FOUND, exit 1.
      const before = await cli(
        ['hls', 'inspect', uploaded.id, '--tenant', tenant, '--json'],
        env,
      );
      assert.equal(before.code, 1);
      assert.equal(
        (JSON.parse(before.stdout) as { error: { code: string } }).error.code,
        'NOT_FOUND',
      );

      const reprocess = await cli(
        [
          'reprocess',
          uploaded.id,
          '--tenant',
          tenant,
          '--preset',
          'video-hls',
          '--json',
        ],
        env,
      );
      assert.equal(reprocess.code, 0, reprocess.stdout + reprocess.stderr);
      const job = JSON.parse(reprocess.stdout) as {
        type: string;
        state: string;
      };
      assert.equal(job.type, 'hls');
      assert.equal(job.state, 'succeeded', reprocess.stdout);

      const inspect = await cli(
        ['hls', 'inspect', uploaded.id, '--tenant', tenant, '--json'],
        env,
      );
      assert.equal(inspect.code, 0, inspect.stdout + inspect.stderr);
      assert.ok(!inspect.stdout.includes('http'), 'no URLs');
      assert.ok(!inspect.stdout.includes(`${uploaded.id}_hls`), 'no keys');
      const info = JSON.parse(inspect.stdout) as Record<string, unknown> & {
        fileId: string;
        renditions: Array<{ name: string; height: number }>;
        segmentCount: number;
        segmentSeconds: number;
        bytes: number;
      };
      assert.equal(info.fileId, uploaded.id);
      assert.deepEqual(
        info.renditions.map((item) => [item.name, item.height]),
        [['240p', 240]],
      );
      assert.equal(info.segmentSeconds, 2);
      assert.ok(info.segmentCount >= 5, `segments ${info.segmentCount}`);
      assert.ok(info.bytes > 0);
      // The --json output conforms to its cli-output.schema.json branch and to
      // no other branch (oneOf).
      const branches = cliSchemaBranches();
      const hlsBranch = branches.find(
        (item) => item.title === 'HLS package info (experimental)',
      );
      assert.ok(hlsBranch);
      assert.deepEqual(schemaErrors(hlsBranch, info), []);
      for (const other of branches) {
        if (other === hlsBranch) continue;
        const target = other.$ref
          ? (JSON.parse(
              readFileSync(
                new URL(`../schemas/${other.$ref}`, import.meta.url),
                'utf8',
              ),
            ) as SchemaNode)
          : other;
        assert.notDeepEqual(schemaErrors(target, info), [], other.title);
      }
      const notFound = JSON.parse(before.stdout) as unknown;
      const errorBranch = branches.find(
        (item) => item.title === 'Error output',
      );
      assert.ok(errorBranch);
      assert.deepEqual(schemaErrors(errorBranch, notFound), []);

      // --only-failed (the default) keeps the ready package; --all-versions
      // (onlyFailed: false) encodes a new one.
      const packageOf = async (): Promise<string> => {
        const result = await cli(
          ['hls', 'inspect', uploaded.id, '--tenant', tenant, '--json'],
          env,
        );
        return (JSON.parse(result.stdout) as { packageId: string }).packageId;
      };
      const kept = await cli(
        [
          'reprocess',
          uploaded.id,
          '--tenant',
          tenant,
          '--preset',
          'video-hls',
          '--only-failed',
          '--json',
        ],
        env,
      );
      assert.equal(kept.code, 0, kept.stdout + kept.stderr);
      assert.equal(await packageOf(), info.packageId);
      const rebuilt = await cli(
        [
          'reprocess',
          uploaded.id,
          '--tenant',
          tenant,
          '--preset',
          'video-hls',
          '--all-versions',
          '--json',
        ],
        env,
      );
      assert.equal(rebuilt.code, 0, rebuilt.stdout + rebuilt.stderr);
      const rebuiltPackage = await packageOf();
      assert.notEqual(rebuiltPackage, info.packageId);

      // Human output: summary lines, one line per rendition, no URLs.
      const human = await cli(
        ['hls', 'inspect', uploaded.id, '--tenant', tenant],
        env,
      );
      assert.equal(human.code, 0);
      assert.match(human.stdout, /package\s+\S+/);
      assert.match(human.stdout, /^\s+240p\s+\d+x240\s+\d+ bps\s+avc1\./m);
      assert.ok(!human.stdout.includes('http'));

      // Argument errors: exit 2.
      const noTenant = await cli(['hls', 'inspect', uploaded.id], env);
      assert.equal(noTenant.code, 2);
      assert.match(noTenant.stderr, /--tenant/);
      const noFile = await cli(['hls', 'inspect', '--tenant', tenant], env);
      assert.equal(noFile.code, 2);
      const unknown = await cli(['hls', 'encode', uploaded.id], env);
      assert.equal(unknown.code, 2);
      assert.match(unknown.stderr, /Unknown hls command\. Use inspect\./);
      const noPreset = await cli(
        ['reprocess', uploaded.id, '--tenant', tenant, '--preset'],
        env,
      );
      assert.equal(noPreset.code, 2);

      // Missing file, and another tenant's file: FILE_NOT_FOUND (files.get), exit 1.
      const missing = await cli(
        ['hls', 'inspect', 'file_missing', '--tenant', tenant, '--json'],
        env,
      );
      assert.equal(missing.code, 1);
      assert.equal(
        (JSON.parse(missing.stdout) as { error: { code: string } }).error.code,
        'FILE_NOT_FOUND',
      );
      const otherTenant = await cli(
        ['hls', 'inspect', uploaded.id, '--tenant', 'tenant-other'],
        env,
      );
      assert.equal(otherTenant.code, 1);
      assert.match(otherTenant.stderr, /^FILE_NOT_FOUND:/);

      // Help lists the new commands.
      const help = await cli(['--help'], env);
      assert.match(help.stdout, /filevora hls inspect <fileId> --tenant <id>/);
      assert.match(help.stdout, /reprocess .*\[--preset <name>\]/);

      // MCP: read-only tool, same metadata, no URLs. The tenant is the
      // server identity (1.6.0); the config is the server's own. The CLI
      // reads first, before this process opens the same SQLite file.
      const current = await cli(
        ['hls', 'inspect', uploaded.id, '--tenant', tenant, '--json'],
        env,
      );
      const mcpFiles = createFiles({}, env);
      const runtime = {
        scopes: ['read' as const],
        config: mcpFiles.config,
        files: mcpFiles,
        identity: {
          principal: { id: 'mcp', tenantId: tenant },
          source: 'stdio-config' as const,
        },
      };
      try {
        const listed = await handleMcpMessage(
          { jsonrpc: '2.0', id: 1, method: 'tools/list' },
          { runtime },
        );
        const tool = (
          listed?.result as {
            tools: Array<{ name: string; description: string }>;
          }
        ).tools.find((item) => item.name === 'get_hls_info');
        assert.ok(tool);
        assert.ok(tool.description.startsWith('[Experimental]'));
        const called = await handleMcpMessage(
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'get_hls_info',
              arguments: { fileId: uploaded.id },
            },
          },
          { runtime },
        );
        const result = called?.result as {
          content: Array<{ text: string }>;
          structuredContent: Record<string, unknown>;
          isError?: boolean;
        };
        assert.notEqual(result.isError, true, result.content[0]?.text);
        const text = result.content[0]?.text ?? '';
        assert.ok(!JSON.stringify(result).includes('http'));
        assert.ok(!text.includes(rebuiltPackage));
        // 1.6.0: the HLS info is structuredContent (same fields as the CLI).
        assert.deepEqual(result.structuredContent, JSON.parse(current.stdout));
        assert.equal(result.structuredContent.packageId, rebuiltPackage);
        const hlsSpec = MCP_TOOL_SPECS.find(
          (item) => item.name === 'get_hls_info',
        )!;
        assert.deepEqual(
          await schemaIssues(hlsSpec.outputSchema!, result.structuredContent),
          [],
        );

        // A server configured for another tenant cannot see the file.
        const wrongTenant = await handleMcpMessage(
          {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: {
              name: 'get_hls_info',
              arguments: { fileId: uploaded.id },
            },
          },
          {
            runtime: {
              ...runtime,
              identity: {
                principal: { id: 'mcp', tenantId: 'tenant-other' },
                source: 'stdio-config' as const,
              },
            },
          },
        );
        const denied = wrongTenant?.result as {
          content: Array<{ text: string }>;
          isError?: boolean;
        };
        assert.equal(denied.isError, true);
        assert.match(denied.content[0]?.text ?? '', /^FILE_NOT_FOUND:/);
        // A model-chosen tenant is refused before any lookup.
        const removed = await handleMcpMessage(
          {
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: {
              name: 'get_hls_info',
              arguments: { tenantId: 'tenant-other', fileId: uploaded.id },
            },
          },
          { runtime },
        );
        assert.equal((removed?.result as { isError?: boolean }).isError, true);
        assert.match(
          (removed?.result as { content: Array<{ text: string }> }).content[0]
            ?.text ?? '',
          /tenantId is not accepted/,
        );
        const noArgs = await handleMcpMessage(
          {
            jsonrpc: '2.0',
            id: 5,
            method: 'tools/call',
            params: { name: 'get_hls_info', arguments: {} },
          },
          { runtime },
        );
        assert.equal((noArgs?.result as { isError?: boolean }).isError, true);
      } finally {
        await mcpFiles.close();
      }
    } finally {
      await stack.files.close().catch(() => undefined);
      await stack.closeEmulator();
    }
  },
);
