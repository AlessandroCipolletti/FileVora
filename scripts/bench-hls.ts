/**
 * HLS encode benchmark (experimental feature, see docs/benchmarks/hls.md).
 *
 * Generates a synthetic 1080p30 sample (testsrc2 + 440 Hz sine) in a temp dir,
 * then runs the exact FFmpeg argv that `encodeHls` runs (`buildHlsArgs` from the
 * built package) with the default ladder, 6 s fMP4 segments, and shared audio.
 * Encode-only: no S3, no database, no network. Sample generation is not timed.
 *
 * Run after `pnpm build`:
 *   node --experimental-strip-types scripts/bench-hls.ts [--minutes 10]
 *     [--renditions 360,480,720,1080] [--threads N] [--keep]
 *
 * `--threads N` adds `-threads N` as an output option (caps libx264 threads)
 * to approximate a smaller worker. The default uses every core, like the worker.
 * CPU time and peak RSS come from `/usr/bin/time` when it exists.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { cpus, platform, release, tmpdir, totalmem } from 'node:os';
import path from 'node:path';
import {
  DEFAULT_HLS_BITRATES,
  DEFAULT_HLS_RENDITIONS,
  DEFAULT_HLS_SEGMENT_SECONDS,
} from '../packages/filevora/dist/hls/defaults.js';
import { buildHlsArgs } from '../packages/filevora/dist/hls/encoder.js';
import { probeMedia } from '../packages/filevora/dist/processors/ffmpeg.js';

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const minutes = Number(flag('minutes') ?? 10);
const renditions = (flag('renditions') ?? DEFAULT_HLS_RENDITIONS.join(','))
  .split(',')
  .map(Number);
const threads = flag('threads');
const keep = process.argv.includes('--keep');

if (!(minutes > 0) || renditions.some((value) => !Number.isInteger(value))) {
  console.error('Usage: --minutes <n> --renditions 360,480,720,1080');
  process.exit(2);
}
if (threads !== undefined && !/^[1-9]\d{0,2}$/.test(threads)) {
  console.error('--threads takes a positive integer.');
  process.exit(2);
}
if (spawnSync('ffmpeg', ['-version']).status !== 0) {
  console.error('ffmpeg is not on PATH.');
  process.exit(2);
}

const seconds = Math.round(minutes * 60);
const dir = mkdtempSync(path.join(tmpdir(), 'filevora-bench-hls-'));
const source = path.join(dir, 'in.mp4');
const outDir = path.join(dir, 'out');

function machine(): Record<string, string> {
  const ffmpegVersion =
    spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).stdout.split(
      '\n',
    )[0] ?? 'unknown';
  let cpu = cpus()[0]?.model ?? 'unknown';
  if (platform() === 'darwin') {
    const brand = spawnSync('sysctl', ['-n', 'machdep.cpu.brand_string'], {
      encoding: 'utf8',
    }).stdout.trim();
    if (brand) cpu = brand;
  }
  return {
    cpu,
    logicalCores: String(cpus().length),
    memoryGiB: (totalmem() / 1024 ** 3).toFixed(0),
    os: `${platform()} ${release()}`,
    ffmpeg: ffmpegVersion,
    node: process.version,
  };
}

function walk(root: string): {
  bytes: number;
  objects: number;
  segments: number;
} {
  let bytes = 0;
  let objects = 0;
  let segments = 0;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      const inner = walk(full);
      bytes += inner.bytes;
      objects += inner.objects;
      segments += inner.segments;
    } else {
      bytes += statSync(full).size;
      objects += 1;
      if (entry.name.startsWith('seg_')) segments += 1;
    }
  }
  return { bytes, objects, segments };
}

function mib(bytes: number): string {
  return (bytes / 1024 ** 2).toFixed(1);
}

function duration(totalSeconds: number): string {
  const s = Math.round(totalSeconds);
  const m = Math.floor(s / 60);
  return m > 0 ? `${m} min ${String(s % 60).padStart(2, '0')} s` : `${s} s`;
}

/** Parses `/usr/bin/time -l` (BSD) or `-v` (GNU) output. */
function parseTime(text: string): { cpuSeconds?: number; maxRssMiB?: number } {
  const bsd = /([\d.]+) real\s+([\d.]+) user\s+([\d.]+) sys/.exec(text);
  const bsdRss = /(\d+)\s+maximum resident set size/.exec(text);
  if (bsd) {
    return {
      cpuSeconds: Number(bsd[2]) + Number(bsd[3]),
      ...(bsdRss ? { maxRssMiB: Number(bsdRss[1]) / 1024 ** 2 } : {}),
    };
  }
  const user = /User time \(seconds\): ([\d.]+)/.exec(text);
  const sys = /System time \(seconds\): ([\d.]+)/.exec(text);
  const gnuRss = /Maximum resident set size \(kbytes\): (\d+)/.exec(text);
  return {
    ...(user && sys ? { cpuSeconds: Number(user[1]) + Number(sys[1]) } : {}),
    ...(gnuRss ? { maxRssMiB: Number(gnuRss[1]) / 1024 } : {}),
  };
}

function run(
  command: string,
  args: string[],
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-64 * 1024);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

try {
  console.error(`Generating a ${minutes}-minute 1080p30 sample in ${dir} ...`);
  const generated = await run('ffmpeg', [
    '-hide_banner',
    '-nostdin',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `testsrc2=size=1920x1080:rate=30:duration=${seconds}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:duration=${seconds}`,
    '-shortest',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    source,
  ]);
  if (generated.code !== 0) throw new Error(generated.stderr.slice(-2000));

  const probe = await probeMedia('ffprobe', source, 30_000);
  const plan = buildHlsArgs({
    source,
    outDir,
    probe,
    options: {
      renditions,
      segmentSeconds: DEFAULT_HLS_SEGMENT_SECONDS,
      audio: 'shared',
      segmentFormat: 'fmp4',
      bitrates: { ...DEFAULT_HLS_BITRATES },
    },
    maxOutputHeight: 1080,
  });
  const args = [...plan.args];
  if (threads !== undefined) {
    args.splice(
      args.indexOf('-f', args.indexOf('-c:v')),
      0,
      '-threads',
      threads,
    );
  }

  const timeBinary =
    platform() === 'darwin' || platform() === 'linux' ? '/usr/bin/time' : '';
  const timeFlag = platform() === 'darwin' ? '-l' : '-v';
  const useTime =
    timeBinary !== '' && spawnSync(timeBinary, [timeFlag, 'true']).status === 0;

  console.error(
    `Encoding ${plan.renditions.map((r) => r.name).join('/')} + audio ...`,
  );
  const started = process.hrtime.bigint();
  const encoded = useTime
    ? await run(timeBinary, [timeFlag, 'ffmpeg', ...args])
    : await run('ffmpeg', args);
  const wallSeconds = Number(process.hrtime.bigint() - started) / 1e9;
  if (encoded.code !== 0) throw new Error(encoded.stderr.slice(-2000));
  const time = useTime ? parseTime(encoded.stderr) : {};

  const perRendition = [
    ...plan.renditions.map((r) => r.name),
    ...(plan.hasAudio ? ['audio'] : []),
  ].map((name) => ({ name, ...walk(path.join(outDir, name)) }));
  const total = walk(outDir);
  const sourceBytes = statSync(source).size;
  // Playlists and init segments do not grow with duration; media segments do.
  const fixedObjects = total.objects - total.segments;
  const speed = seconds / wallSeconds;

  const lines: string[] = [];
  lines.push('## Machine', '');
  for (const [key, value] of Object.entries(machine())) {
    lines.push(`- ${key}: ${value}`);
  }
  lines.push(
    `- threads: ${threads ?? 'FFmpeg default (all cores)'}`,
    '',
    '## Measured',
    '',
    `Source: ${minutes} min 1080p30 testsrc2 + sine, ${mib(sourceBytes)} MiB.`,
    '',
    '| Rendition | Size (MiB) | Objects |',
    '| --- | ---: | ---: |',
    ...perRendition.map(
      (r) => `| ${r.name} | ${mib(r.bytes)} | ${r.objects} |`,
    ),
    `| total (incl. master) | ${mib(total.bytes)} | ${total.objects} |`,
    '',
    `- wall time: ${wallSeconds.toFixed(1)} s (${duration(wallSeconds)})`,
    `- speed: ${speed.toFixed(2)}x realtime (media seconds / wall seconds)`,
    ...(time.cpuSeconds !== undefined
      ? [
          `- CPU time (user+sys): ${time.cpuSeconds.toFixed(1)} s (${(time.cpuSeconds / wallSeconds).toFixed(1)} cores busy on average)`,
        ]
      : ['- CPU time: not measured (/usr/bin/time unavailable)']),
    ...(time.maxRssMiB !== undefined
      ? [`- FFmpeg peak RSS: ${time.maxRssMiB.toFixed(0)} MiB`]
      : []),
    `- peak local disk (encode-only, nothing uploaded): ${mib(total.bytes)} MiB`,
    '',
    '## Linear extrapolation',
    '',
    '| Duration | Wall time | Output (MiB) | Objects |',
    '| --- | ---: | ---: | ---: |',
  );
  for (const [label, factor] of [
    [`${minutes} min (measured)`, 1],
    ['1 h', 3600 / seconds],
    ['2 h', 7200 / seconds],
  ] as const) {
    lines.push(
      `| ${label} | ${duration(wallSeconds * factor)} | ${mib(total.bytes * factor)} | ${fixedObjects + Math.round(total.segments * factor)} |`,
    );
  }
  console.log(lines.join('\n'));
} finally {
  if (keep) console.error(`Kept ${dir}`);
  else rmSync(dir, { recursive: true, force: true });
}
