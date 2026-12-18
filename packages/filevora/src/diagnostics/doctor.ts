import { spawnSync } from 'node:child_process';
import {
  type CreateFilesOptions,
  type ResolvedConfig,
  resolveConfig,
} from '../config/load.js';
import { isFileSdkError } from '../errors/error.js';
import { openBackend } from '../metadata/backend.js';
import { migrate } from '../metadata/migrate.js';
import { openSqlite } from '../metadata/sqlite.js';
import { hasVersionMetadataColumn } from '../metadata/version-columns.js';
import {
  probeFfmpegEncoders,
  probeFfmpegHlsSupport,
  selectPosterEncoder,
} from '../processors/ffmpeg.js';
import { listPresets } from '../presets/catalog.js';
import { FILEVORA_VERSION, METADATA_EXPORT_VERSION } from '../version.js';
import { described, type DoctorCheck } from './check.js';
import {
  binaryCheck,
  hlsFfmpegCheck,
  hlsLimitsCheck,
  hlsSchemaCheck,
} from './checks/binaries.js';
import {
  dedupChecks,
  placeholdersChecks,
  smartCropCheck,
} from './checks/content.js';
import { envVarsCheck } from './checks/env.js';
import { jobsAndEventsChecks } from './checks/jobs.js';
import { foldersCheck, trashChecks, webhookCheck } from './checks/lifecycle.js';
import { mcpChecks } from './checks/mcp.js';
import {
  deliveryCacheCheck,
  redisCheck,
  scannerCheck,
  signingSecretCheck,
  usageChecks,
} from './checks/platform.js';
import { telemetryChecks } from './checks/telemetry.js';

export interface DoctorReport {
  ok: boolean;
  version: string;
  metadataExportVersion: number;
  checks: DoctorCheck[];
}

export interface DoctorRunOptions {
  /** When true, check every content row for refcount integrity. */
  deep?: boolean;
}

/** Read-only-as-possible environment report. Migrations are applied because they are idempotent. */
export async function runDoctor(
  options: CreateFilesOptions = {},
  env: NodeJS.ProcessEnv = process.env,
  runOpts: DoctorRunOptions = {},
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const [major = 0, minor = 0] = process.versions.node
    .split('.')
    .map((part) => Number(part));
  const nodeOk = major > 22 || (major === 22 && minor >= 13);
  checks.push(
    described({
      id: 'node',
      status: nodeOk ? 'pass' : 'fail',
      required: true,
      message: `Node ${process.version}`,
      code: nodeOk ? 'OK' : 'DOCTOR_NODE',
      explanation: nodeOk
        ? `Node ${process.version} meets the engine requirement.`
        : 'Filevora needs Node.js 22.13 or newer.',
      fix: 'Install Node.js 22.13 or newer and run the command again.',
    }),
  );
  checks.push(envVarsCheck(env));
  let config: ResolvedConfig | undefined;
  try {
    config = resolveConfig(options, env);
    checks.push(
      described({
        id: 'config',
        status: 'pass',
        required: true,
        message: 'Configuration is valid.',
        code: 'OK',
        explanation: `Database driver is ${config.database.driver}.`,
        fix: 'No change is required.',
      }),
    );
    checks.push(
      described({
        id: 'database',
        status: 'pass',
        required: true,
        message: config.database.driver,
        code: 'OK',
        explanation: `Metadata uses ${config.database.driver}.`,
        fix: 'No change is required.',
      }),
    );
  } catch (error) {
    const message = isFileSdkError(error)
      ? `${error.code}: ${error.message}`
      : 'Configuration is invalid.';
    checks.push(
      described({
        id: 'config',
        status: 'fail',
        required: true,
        message,
        code: 'DOCTOR_CONFIG_INVALID',
        explanation: message,
        fix: 'Run npx filevora config validate --json and correct the reported field.',
      }),
    );
  }
  if (config) {
    let storage: { close?: () => Promise<void> } | undefined;
    try {
      const { openStorage } = await import('../storage/stage.js');
      const driver = await openStorage(config.storage);
      storage = driver;
      const key = `.filevora/doctor-${process.pid}-${Date.now()}`;
      await driver.putObject({
        key,
        body: Buffer.from('ok'),
        contentType: 'text/plain',
      });
      const head = await driver.headObject(key);
      await driver.deleteObject(key);
      if (!head || head.bytes < 2) throw new Error('read mismatch');
      checks.push(
        described({
          id: 'storage',
          status: 'pass',
          required: true,
          message: 'S3 storage round trip succeeded.',
          code: 'OK',
          explanation: `Wrote, read, and deleted a probe in ${config.storage.s3.bucket}.`,
          fix: 'No change is required.',
        }),
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'request failed';
      checks.push(
        described({
          id: 'storage',
          status: 'fail',
          required: true,
          message: 'S3 storage round trip failed.',
          code: 'DOCTOR_STORAGE_ROUNDTRIP',
          explanation: `The bucket ${config.storage.s3.bucket} did not complete a write, read, and delete. ${detail}`,
          fix: 'Check FILEVORA_S3_BUCKET, FILEVORA_S3_ENDPOINT, FILEVORA_S3_REGION, and the access key pair. Confirm the process can reach the endpoint.',
        }),
      );
    } finally {
      await storage?.close?.();
    }
  }
  if (!config) {
    checks.push(
      described({
        id: 'metadata',
        status: 'fail',
        required: true,
        message: 'Metadata was not checked because configuration is invalid.',
        code: 'DOCTOR_CONFIG_INVALID',
        explanation:
          'Set FILEVORA_DATABASE_URL, REDIS_URL, and FILEVORA_S3_BUCKET.',
        fix: 'Run npx filevora config validate --json.',
      }),
    );
  } else if (config.database.driver === 'sqlite' && config.database.filename) {
    try {
      const sql = openSqlite(config.database.filename);
      await migrate(sql, 'sqlite');
      await sql.get('SELECT COUNT(*) AS n FROM filevora_assets');
      const hlsColumn = await hasVersionMetadataColumn(sql);
      await sql.close();
      checks.push(
        described({
          id: 'metadata',
          status: 'pass',
          required: true,
          message: 'Host SQLite database has the filevora_assets tables.',
          code: 'OK',
          explanation: 'Migration has been applied.',
          fix: 'No change is required.',
        }),
      );
      checks.push(hlsSchemaCheck(hlsColumn));
    } catch {
      checks.push(
        described({
          id: 'metadata',
          status: 'fail',
          required: true,
          message: 'The host SQLite database could not be opened.',
          code: 'DOCTOR_DATABASE_UNREACHABLE',
          explanation: 'SQLite did not accept a connection or migration.',
          fix: 'Check FILEVORA_DATABASE_URL and run npx filevora migrate.',
        }),
      );
    }
  } else if (
    config.database.driver === 'postgres' ||
    config.database.driver === 'mysql'
  ) {
    try {
      const sql = await openBackend(config);
      let hlsColumn: boolean;
      try {
        await sql.get('SELECT COUNT(*) AS n FROM filevora_assets');
        hlsColumn = await hasVersionMetadataColumn(sql);
      } finally {
        await sql.close();
      }
      checks.push(
        described({
          id: 'metadata',
          status: 'pass',
          required: true,
          message: `${config.database.driver} is reachable and migrated.`,
          code: 'OK',
          explanation: 'The host database answered and filevora_assets exists.',
          fix: 'No change is required.',
        }),
      );
      checks.push(hlsSchemaCheck(hlsColumn));
    } catch {
      checks.push(
        described({
          id: 'metadata',
          status: 'fail',
          required: true,
          message: `${config.database.driver} could not be queried.`,
          code: 'DOCTOR_DATABASE_UNREACHABLE',
          explanation:
            'Filevora could not connect or the Filevora tables are missing.',
          fix: 'Check FILEVORA_DATABASE_URL and run npx filevora migrate.',
        }),
      );
    }
  }
  checks.push(await redisCheck(config, env));
  checks.push(deliveryCacheCheck(env));
  if (config) checks.push(...usageChecks(config, env));
  const ffmpegPath = config?.processing.ffmpegPath ?? 'ffmpeg';
  const ffmpegBinary = binaryCheck(
    'ffmpeg',
    ffmpegPath,
    ['-version'],
    'DOCTOR_FFMPEG_MISSING',
    'Install ffmpeg and ensure it is on PATH.',
  );
  checks.push(ffmpegBinary);
  checks.push(
    binaryCheck(
      'ffprobe',
      config?.processing.ffprobePath ?? 'ffprobe',
      ['-version'],
      'DOCTOR_FFPROBE_MISSING',
      'Install ffprobe, usually from the same package as ffmpeg.',
    ),
  );
  const encoderList = probeFfmpegEncoders(ffmpegPath);
  const posterEncoder = selectPosterEncoder(encoderList);
  checks.push(
    described({
      id: 'ffmpeg-webp',
      status: posterEncoder === 'libwebp' ? 'pass' : 'warn',
      required: false,
      message:
        posterEncoder === 'libwebp'
          ? 'FFmpeg can encode WebP posters with libwebp.'
          : 'FFmpeg has no libwebp encoder. Video posters are encoded by Sharp.',
      code: posterEncoder === 'libwebp' ? 'OK' : 'DOCTOR_FFMPEG_WEBP',
      explanation:
        'Video posters use libwebp when the binary lists that encoder. Otherwise Sharp writes them.',
      fix: 'No change is required. Install a ffmpeg build with libwebp only if you want ffmpeg to encode posters.',
    }),
  );
  if (ffmpegBinary.status === 'pass') {
    checks.push(
      hlsFfmpegCheck(await probeFfmpegHlsSupport(ffmpegPath, encoderList)),
    );
  }
  if (config) checks.push(hlsLimitsCheck(config));
  const pdftoppm = spawnSync('pdftoppm', ['-v'], { encoding: 'utf8' });
  const pdftoppmLine =
    `${pdftoppm.stderr ?? ''}\n${pdftoppm.stdout ?? ''}`
      .split('\n')
      .find((line) => line.trim().length > 0) ?? 'pdftoppm found';
  checks.push(
    described({
      id: 'pdftoppm',
      status: pdftoppm.status === 0 ? 'pass' : 'warn',
      required: false,
      message:
        pdftoppm.status === 0
          ? pdftoppmLine
          : 'pdftoppm was not found. PDF text extraction still runs. Page images fail until Poppler is installed.',
      code: pdftoppm.status === 0 ? 'OK' : 'DOCTOR_PDFTOPPM_MISSING',
      explanation:
        'pdftoppm from Poppler renders PDF page thumbnails and the first-page preview. Text extraction does not need it.',
      fix: 'Install Poppler so pdftoppm is on PATH. Debian and Ubuntu: poppler-utils. macOS: brew install poppler.',
    }),
  );
  const office = spawnSync('soffice', ['--version'], { encoding: 'utf8' });
  const officeLine =
    `${office.stdout ?? ''}\n${office.stderr ?? ''}`
      .split('\n')
      .find((line) => line.trim().length > 0) ?? 'LibreOffice found';
  checks.push(
    described({
      id: 'libreoffice',
      status: office.status === 0 ? 'pass' : 'warn',
      required: false,
      message:
        office.status === 0
          ? officeLine
          : 'soffice was not found. Office-to-PDF conversion is unavailable.',
      code: office.status === 0 ? 'OK' : 'DOCTOR_LIBREOFFICE_MISSING',
      explanation:
        'LibreOffice converts Word, PowerPoint, and Excel files to PDF. PDF text, merge, split, and page images do not need it.',
      fix: 'Install LibreOffice and leave soffice on PATH. The office-pdf preset then writes a PDF version.',
    }),
  );
  checks.push(await scannerCheck(env));
  if (config) checks.push(await webhookCheck(config));
  if (config) checks.push(signingSecretCheck(config));
  if (config) {
    checks.push(...(await trashChecks(config)));
    checks.push(foldersCheck(config));
  }
  if (config) {
    checks.push(...(await jobsAndEventsChecks(config, env)));
  }
  if (config) {
    checks.push(...(await dedupChecks(config, runOpts.deep === true)));
  }
  if (config) {
    checks.push(...(await placeholdersChecks(config)));
    checks.push(await smartCropCheck(config));
  }
  if (config) {
    const custom = listPresets(config.presets).filter(
      (preset) => preset.source === 'custom',
    );
    checks.push(
      described({
        id: 'presets',
        status: 'pass',
        required: false,
        message: `Default preset ${config.defaults.preset} is available. Thumbnail width is ${config.defaults.thumbnailWidth}.`,
        code: 'OK',
        explanation:
          custom.length === 0
            ? 'Built-in image and video presets are available. No custom presets are configured. FILEVORA_THUMBNAIL_WIDTH is 320 or 480.'
            : `Custom presets: ${custom.map((preset) => preset.name).join(', ')}. FILEVORA_THUMBNAIL_WIDTH is 320 or 480.`,
        fix: 'Set FILEVORA_DEFAULT_PRESET or define presets in config. See docs/presets.md.',
      }),
    );
    const describedReady = Boolean(config.descriptions.apiKey);
    checks.push(
      described({
        id: 'descriptions',
        status: describedReady ? 'pass' : 'warn',
        required: false,
        message: describedReady
          ? `Gemini descriptions use ${config.descriptions.model}. Semantic search embeds them with ${config.search.embeddingModel} at ${config.search.embeddingDimensions} dimensions. Content is sent to Google only when a description or a search query runs. Embedding sends a rendition of the file with its description when Google accepts the type.`
          : 'Descriptions are off. Set FILEVORA_GEMINI_API_KEY to send assets to Google Gemini.',
        code: describedReady ? 'OK' : 'DESCRIPTION_NOT_CONFIGURED',
        explanation:
          'Descriptions and tags are rows in the host database. The bytes sent to Gemini are a smaller derivative when one exists.',
        fix: 'Set FILEVORA_DATABASE_URL and FILEVORA_GEMINI_API_KEY. See docs/descriptions.md.',
      }),
    );
  }
  checks.push(...(await telemetryChecks(config, env)));
  checks.push(...mcpChecks(options, config, env));
  return {
    ok: checks.every((check) => !check.required || check.status === 'pass'),
    version: FILEVORA_VERSION,
    metadataExportVersion: METADATA_EXPORT_VERSION,
    checks,
  };
}
