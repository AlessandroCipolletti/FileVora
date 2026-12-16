import { spawnSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { basename, parse as parsePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type CreateFilesOptions,
  type ResolvedConfig,
  type ResolvedMcp,
  resolveConfig,
  resolveMcpConfig,
} from '../config/load.js';
import { ENV_OPTION_MAP } from '../config/schema.js';
import { isFileSdkError } from '../errors/error.js';
import { openBackend } from '../metadata/backend.js';
import { migrate } from '../metadata/migrate.js';
import { openSqlite } from '../metadata/sqlite.js';
import { hasVersionMetadataColumn } from '../metadata/version-columns.js';
import { parseDetectorList } from '../smart-crop/detectors/chain.js';
import { countImagesMissingSmartVersions } from '../smart-crop/missing.js';
import { assertWebhookUrl } from '../webhooks/target.js';
import {
  HLS_MIN_FFMPEG_VERSION,
  probeFfmpegEncoders,
  probeFfmpegHlsSupport,
  selectPosterEncoder,
} from '../processors/ffmpeg.js';
import { FILEVORA_VERSION, METADATA_EXPORT_VERSION } from '../version.js';
import { mcpSdkInfo, mcpSdkInstallHint } from '../mcp/sdk.js';
import { listPresets } from '../presets/catalog.js';
import type { TelemetryDescription } from '../telemetry/index.js';

interface DoctorCheck {
  id: string;
  status: 'pass' | 'fail' | 'warn';
  required: boolean;
  message: string;
  code: string;
  explanation: string;
  fix: string;
}

export interface DoctorReport {
  ok: boolean;
  version: string;
  metadataExportVersion: number;
  checks: DoctorCheck[];
}

const LEGACY_ENV_PREFIX = ['FILES', ''].join('_');

const NON_CONFIG_ENV_KEYS = new Set<string>([
  'FILEVORA_CONFIG_PATH',
  'FILEVORA_WORKER_CHILD',
  'FILEVORA_RESUME_STRATEGY',
  'FILEVORA_RESUME_PERSIST_BLOB',
  'FILEVORA_RESUME_MAX_PERSISTED_BYTES',
  'FILEVORA_PROGRESS_CHANNEL',
  'FILEVORA_PROGRESS_POLL_MS',
  'FILEVORA_POSTGRES_URL',
  'FILEVORA_MYSQL_URL',
  'FILEVORA_CALIBRATION_GEMINI_KEY',
  'FILEVORA_CALIBRATION_FILES_DIR',
]);

const KNOWN_ENV_KEYS = new Set<string>([
  ...Object.keys(ENV_OPTION_MAP),
  ...NON_CONFIG_ENV_KEYS,
]);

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

const RENAMED_ENV_KEYS: Record<string, string> = {
  FILEVORA_UPLOAD_SESSION_TTL_SECONDS: 'FILEVORA_UPLOAD_TTL_SECONDS',
  FILEVORA_DESCRIBE_ASSETS: 'FILEVORA_DESCRIBE_FILES',
};

async function dedupChecks(
  config: ResolvedConfig,
  deep: boolean,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const { collectDedupDoctorData } = await import('../cli/dedup-backfill.js');
  try {
    const data = await collectDedupDoctorData(config, deep);
    const { settings } = data;
    const coveragePct = Math.round(settings.contentIdCoverage * 1000) / 10;
    checks.push(
      described({
        id: 'dedup',
        status: 'pass',
        required: false,
        message: `dedup.mode=${settings.mode}, scope=${settings.scope}, instantUpload=${settings.instantUpload}, discloseToUploader=${settings.discloseToUploader}, reuseDescriptions=${settings.reuseDescriptions}. contentIdCoverage=${coveragePct}% (${deep ? 'deep' : 'sampled'} refcount).`,
        code: 'OK',
        explanation:
          'Content deduplication defaults keep 1.6 store-only behavior until dedup.mode is share or return-existing.',
        fix: 'See docs/dedup.md and adr/0039-content-dedup.md.',
      }),
    );
    const badSet = new Set([
      ...data.refcountMismatchIds,
      ...data.orphanContentIds,
      ...data.zeroRefActiveIds,
    ]);
    const badIds = [...badSet];
    if (badIds.length === 0) {
      checks.push(
        described({
          id: 'dedup-refcount',
          status: 'pass',
          required: false,
          message: deep
            ? 'Every content ref_count matches non-tombstone files.'
            : 'Sampled up to 20 content rows; ref_count matches the file table.',
          code: 'OK',
          explanation:
            'ref_count counts live and trashed files (deleted_at IS NULL) pointing at each content row.',
          fix: 'No change is required.',
        }),
      );
    } else {
      checks.push(
        described({
          id: 'dedup-refcount',
          status: 'fail',
          required: true,
          message: `Content reference integrity failed for: ${badIds.slice(0, 10).join(', ')}${badIds.length > 10 ? ` (+${badIds.length - 10} more)` : ''}.`,
          code: 'DOCTOR_DEDUP_REFCOUNT',
          explanation:
            'ref_count must equal the number of non-tombstone files with that content_id. A content row with ref_count 0 and purge_state active is orphaned.',
          fix: 'Run filevora dedup backfill, inspect the listed content ids, or repair ref_count to match the file table.',
        }),
      );
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'query failed';
    checks.push(
      described({
        id: 'dedup',
        status: 'warn',
        required: false,
        message: 'Dedup checks could not query the content tables.',
        code: 'DOCTOR_DEDUP_UNAVAILABLE',
        explanation: detail,
        fix: 'Run npx filevora migrate and retry the doctor.',
      }),
    );
  }
  return checks;
}

async function placeholdersChecks(
  config: ResolvedConfig,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const { collectPlaceholdersDoctorData } =
    await import('../cli/placeholders-backfill.js');
  try {
    const data = await collectPlaceholdersDoctorData(config);
    if (!data.enabled) {
      checks.push(
        described({
          id: 'placeholders',
          status: 'pass',
          required: false,
          message:
            'Placeholders are disabled (FILEVORA_PLACEHOLDERS_ENABLED=false or formats empty).',
          code: 'OK',
          explanation:
            'Blurred placeholders and dominant color are optional; enable placeholders.* when you want them on FileRecords.',
          fix: 'Set FILEVORA_PLACEHOLDERS_ENABLED=true or placeholders.enabled in config.',
        }),
      );
      return checks;
    }
    const { missing } = data;
    if (missing.total === 0) {
      checks.push(
        described({
          id: 'placeholders',
          status: 'pass',
          required: false,
          message:
            'All image, video, and PDF content rows have placeholder_json set.',
          code: 'OK',
          explanation:
            'Placeholder metadata is stored on deduplicated content rows and reused across files.',
          fix: 'No change is required.',
        }),
      );
      return checks;
    }
    const parts: string[] = [];
    if (missing.image > 0) parts.push(`${missing.image} image`);
    if (missing.video > 0) parts.push(`${missing.video} video`);
    if (missing.pdf > 0) parts.push(`${missing.pdf} pdf`);
    checks.push(
      described({
        id: 'placeholders',
        status: 'warn',
        required: false,
        message: `Missing placeholders on ${missing.total} content row(s) (${parts.join(', ')}).`,
        code: 'DOCTOR_PLACEHOLDERS_MISSING',
        explanation:
          'Older uploads or rows created before 1.9 may lack placeholder_json. Backfill reads thumbnail WebP or poster variants when possible.',
        fix: 'Run filevora placeholders backfill [--tenant <id>] [--dry-run] or reprocessFile({ placeholdersOnly: true }) per file.',
      }),
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'query failed';
    checks.push(
      described({
        id: 'placeholders',
        status: 'warn',
        required: false,
        message: 'Placeholder checks could not query content tables.',
        code: 'DOCTOR_PLACEHOLDERS_UNAVAILABLE',
        explanation: detail,
        fix: 'Run npx filevora migrate and retry the doctor.',
      }),
    );
  }
  return checks;
}

async function smartCropCheck(config: ResolvedConfig): Promise<DoctorCheck> {
  const crop = config.smartCrop;
  if (!crop.enabled) {
    return described({
      id: 'smart-crop',
      status: 'pass',
      required: false,
      message: 'Smart crop is off.',
      code: 'OK',
      explanation:
        'Smart versions are not analyzed or written while smartCrop.enabled is false.',
      fix: 'Set FILEVORA_SMART_CROP_ENABLED=true after filevora migrate when you want -smart twins.',
    });
  }
  const summary = `Smart crop is on. Ratio set ${crop.ratioSet}, minTrim ${crop.minTrim}, detectors ${crop.detector}.`;
  const faces =
    parseDetectorList(crop.detector).includes('faces') && !crop.hostDetector;
  let missing: number;
  try {
    const sql = await openBackend(config);
    try {
      missing = await countImagesMissingSmartVersions(sql, crop.versions);
    } finally {
      await sql.close();
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'query failed';
    return described({
      id: 'smart-crop',
      status: 'warn',
      required: false,
      message: `${summary} Smart crop checks could not count image rows.`,
      code: 'DOCTOR_SMART_CROP_UNAVAILABLE',
      explanation: detail,
      fix: 'Run npx filevora migrate and retry the doctor.',
    });
  }
  const facesNote = faces
    ? ' No face model ships in the package; a host detector is required.'
    : '';
  const missingNote =
    missing > 0 ? ` ${missing} ready image(s) lack a ready smart version.` : '';
  const fixes: string[] = [];
  if (faces) {
    fixes.push('Register a host detector. No face model ships in the package.');
  }
  if (missing > 0) fixes.push('Run `filevora smart-crop backfill`.');
  const warn = faces || missing > 0;
  return described({
    id: 'smart-crop',
    status: warn ? 'warn' : 'pass',
    required: false,
    message: `${summary}${facesNote}${missingNote}`,
    code: faces
      ? 'DOCTOR_SMART_CROP_FACES'
      : missing > 0
        ? 'DOCTOR_SMART_CROP_MISSING'
        : 'OK',
    explanation: faces
      ? 'The faces token is in the detector list, and this package does not ship a face model.'
      : missing > 0
        ? 'Images that were ready before smart crop was enabled have no -smart twin yet.'
        : 'Configured image presets have a ready smart version for each counterpart, or there are no such images.',
    fix: fixes.length > 0 ? fixes.join(' ') : 'No change is required.',
  });
}

function envVarsCheck(env: NodeJS.ProcessEnv): DoctorCheck {
  const warnings: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value === '') continue;
    if (key.startsWith('FILEVORA_') && !KNOWN_ENV_KEYS.has(key)) {
      const suggestion = RENAMED_ENV_KEYS[key] ?? closestEnvKey(key);
      warnings.push(`${key} (did you mean ${suggestion}?)`);
      continue;
    }
    if (key.startsWith(LEGACY_ENV_PREFIX)) {
      const suggestion = suggestLegacyReplacement(key);
      warnings.push(`${key} (legacy prefix; use ${suggestion})`);
    }
  }
  if (warnings.length === 0) {
    return described({
      id: 'env',
      status: 'pass',
      required: false,
      message: 'All FILEVORA_* environment variables are recognized.',
      code: 'OK',
      explanation:
        'Every FILEVORA_* variable in the process environment maps to a known option.',
      fix: 'No change is required.',
    });
  }
  return described({
    id: 'env',
    status: 'warn',
    required: false,
    message: `Unrecognized or legacy environment variables: ${warnings.join('; ')}.`,
    code: 'DOCTOR_UNKNOWN_ENV',
    explanation:
      'Filevora 1.0 uses FILEVORA_* environment variables plus REDIS_URL. Unknown or legacy variables are ignored.',
    fix: `Rename or remove: ${warnings.join('; ')}. See docs/configuration.md.`,
  });
}

function suggestLegacyReplacement(key: string): string {
  const tail = key.slice(LEGACY_ENV_PREFIX.length);
  if (tail === 'REDIS_URL') return 'REDIS_URL';
  if (tail === 'POSTGRES_URL' || tail === 'SQLITE_PATH') {
    return 'FILEVORA_DATABASE_URL';
  }
  if (tail === 'POSTGRES_SCHEMA') return 'FILEVORA_DATABASE_SCHEMA';
  if (tail === 'UPLOAD_SESSION_TTL_SECONDS') {
    return 'FILEVORA_UPLOAD_TTL_SECONDS';
  }
  if (tail === 'DESCRIBE_ASSETS') return 'FILEVORA_DESCRIBE_FILES';
  const renamed = `FILEVORA_${tail}`;
  if (KNOWN_ENV_KEYS.has(renamed)) return renamed;
  return closestEnvKey(renamed);
}

function closestEnvKey(input: string): string {
  let best = 'FILEVORA_DATABASE_URL';
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of KNOWN_ENV_KEYS) {
    const distance = levenshtein(input, candidate);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return best;
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const row = new Array<number>(n + 1);
  for (let j = 0; j <= n; j += 1) row[j] = j;
  for (let i = 1; i <= m; i += 1) {
    let prev = i - 1;
    row[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const temp = row[j] ?? 0;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min((row[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, prev + cost);
      prev = temp;
    }
  }
  return row[n] ?? 0;
}

function described(check: DoctorCheck): DoctorCheck {
  return check;
}

function binaryCheck(
  id: string,
  command: string,
  args: string[],
  code: string,
  fix: string,
): DoctorCheck {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 10_000,
  });
  const found = result.status === 0;
  return described({
    id,
    status: found ? 'pass' : 'fail',
    required: false,
    message: found
      ? (result.stdout.split('\n')[0] ?? `${command} found`)
      : `${command} was not found.`,
    code: found ? 'OK' : code,
    explanation: found
      ? `${command} answered ${args.join(' ')}.`
      : `${command} is required for media jobs.`,
    fix: found ? 'No change is required.' : fix,
  });
}

/**
 * Experimental HLS output stores its package details in
 * `filevora_asset_versions.metadata_json` (added in 1.4.0). With
 * `FILEVORA_AUTO_MIGRATE=false` the column is missing until `filevora migrate`
 * runs: everything else works, HLS publishes fail with `INVALID_CONFIG`.
 */
function hlsSchemaCheck(present: boolean): DoctorCheck {
  return described({
    id: 'hls-schema',
    status: present ? 'pass' : 'warn',
    required: false,
    message: present
      ? 'filevora_asset_versions.metadata_json exists (needed by experimental HLS output).'
      : 'filevora_asset_versions.metadata_json is missing: the 1.4.0 migration has not run.',
    code: present ? 'OK' : 'DOCTOR_HLS_SCHEMA',
    explanation: present
      ? 'The database has the 1.4.0 schema.'
      : 'With FILEVORA_AUTO_MIGRATE=false the 1.4.0 column is added only by `filevora migrate`. Uploads, reads, and delivery keep working; HLS publishes fail with INVALID_CONFIG until the migration runs.',
    fix: present
      ? 'No change is required.'
      : 'Run npx filevora migrate (it migrates even with FILEVORA_AUTO_MIGRATE=false).',
  });
}

function hlsFfmpegCheck(
  support: Awaited<ReturnType<typeof probeFfmpegHlsSupport>>,
): DoctorCheck {
  const minimum = `${HLS_MIN_FFMPEG_VERSION.major}.${HLS_MIN_FFMPEG_VERSION.minor}`;
  const missing: string[] = [];
  if (!support.hlsMuxer) missing.push('the hls muxer');
  if (!support.fmp4) missing.push('fMP4 HLS segments (hls_segment_type fmp4)');
  if (!support.libx264) missing.push('the libx264 encoder');
  if (!support.aac) missing.push('the native aac encoder');
  if (!support.versionOk) {
    missing.push(
      `FFmpeg ${minimum} or newer (found ${support.version ?? 'an older libavformat'})`,
    );
  }
  const ok = missing.length === 0;
  return described({
    id: 'ffmpeg-hls',
    status: ok ? 'pass' : 'warn',
    required: false,
    message: ok
      ? `FFmpeg${support.version ? ` ${support.version}` : ''} supports HLS output (hls muxer with fMP4, libx264, aac).`
      : `FFmpeg cannot encode HLS output (experimental). Missing: ${missing.join(', ')}.`,
    code: ok ? 'OK' : 'DOCTOR_FFMPEG_HLS',
    explanation:
      'HLS output (experimental) needs the hls muxer with fMP4 segments, libx264, and the native aac encoder. The MP4 video presets need libx264 and aac too; image, PDF, and audio presets need none of them.',
    fix: ok
      ? 'No change is required.'
      : `Install an FFmpeg build with libx264 (for example the distro ffmpeg package or a static GPL build). FFmpeg ${minimum} or newer is required; 6.1 or newer is recommended.`,
  });
}

/**
 * Encode seconds per second of video for an HLS ladder, as a rough planning
 * figure: one second per second of 1080p-equivalent pixels (libx264
 * `veryfast` on a small worker with about two cores), summed over the
 * renditions that survive `processing.videoMaxOutputHeight`, never below 0.5
 * (decoding and scaling the source). Rungs are short sides at 16:9.
 */
function hlsEncodeFactor(
  renditions: readonly number[],
  maxOutputHeight: number,
): number {
  const kept = renditions.filter((short) => short <= maxOutputHeight);
  const rungs = kept.length > 0 ? kept : [maxOutputHeight];
  const pixels = rungs.reduce((sum, short) => sum + short * short, 0);
  return Math.max(0.5, pixels / (1080 * 1080));
}

function hlsLimitsCheck(config: ResolvedConfig): DoctorCheck {
  const duration = config.processing.videoMaxDurationSeconds;
  const timeout = config.queue.timeoutSeconds;
  const maxHeight = config.processing.videoMaxOutputHeight;
  const kept = config.hls.defaultRenditions.filter(
    (short) => short <= maxHeight,
  );
  const ladder = (kept.length > 0 ? kept : [maxHeight])
    .map((short) => `${short}p`)
    .join('/');
  const factor = hlsEncodeFactor(config.hls.defaultRenditions, maxHeight);
  const estimate = Math.ceil(duration * factor);
  const tooLow = estimate > timeout;
  return described({
    id: 'hls-limits',
    status: tooLow ? 'warn' : 'pass',
    required: false,
    message: tooLow
      ? `An HLS encode of a ${duration}s video (FILEVORA_VIDEO_MAX_DURATION_SECONDS) with the ${ladder} ladder can take about ${estimate}s on a small worker, longer than FILEVORA_JOB_TIMEOUT_SECONDS (${timeout}). Long HLS encodes can time out.`
      : `The job timeout (${timeout}s) covers an estimated ${estimate}s HLS encode of a ${duration}s video with the ${ladder} ladder.`,
    code: tooLow ? 'DOCTOR_HLS_LIMITS' : 'OK',
    explanation: `HLS output (experimental) encodes every rendition in one FFmpeg run under FILEVORA_JOB_TIMEOUT_SECONDS. The estimate assumes about one second of encoding per second of 1080p-equivalent video (libx264 veryfast on a two-core worker), summed over the ladder: ${factor.toFixed(2)}x the duration for ${ladder}. Faster machines finish sooner; busy or slower ones take longer. A video as long as FILEVORA_VIDEO_MAX_DURATION_SECONDS is the worst case. Measured encode times: docs/benchmarks/hls.md.`,
    fix: tooLow
      ? `Raise FILEVORA_JOB_TIMEOUT_SECONDS to at least ${estimate} (more for slow or shared workers), lower FILEVORA_VIDEO_MAX_DURATION_SECONDS, or use fewer or smaller FILEVORA_HLS_RENDITIONS.`
      : 'No change is required.',
  });
}

function deliveryCacheCheck(env: NodeJS.ProcessEnv): DoctorCheck {
  const flag = env.FILEVORA_DELIVERY_URL_CACHE_ENABLED?.toLowerCase();
  const disabled =
    flag === '0' || flag === 'false' || flag === 'off' || flag === 'no';
  const redis = Boolean(env.REDIS_URL);
  const active = !disabled && redis;
  return described({
    id: 'delivery-url-cache',
    status: 'pass',
    required: false,
    message: active
      ? 'Delivery URL cache uses Redis under filevora:delivery:.'
      : 'Delivery URL cache is off.',
    code: 'OK',
    explanation: disabled
      ? 'FILEVORA_DELIVERY_URL_CACHE_ENABLED is false. Each delivery request signs URLs again.'
      : 'URL maps are cached until the configured TTL or until the asset changes.',
    fix: 'Set REDIS_URL and leave FILEVORA_DELIVERY_URL_CACHE_ENABLED unset to cache signed URL maps.',
  });
}

function usageChecks(
  config: ResolvedConfig,
  env: NodeJS.ProcessEnv,
): DoctorCheck[] {
  const ttl = config.usage.cacheTtlSeconds;
  const redis = Boolean(env.REDIS_URL || config.queue.redisUrl);
  const cacheOn = ttl > 0 && redis;
  const checks: DoctorCheck[] = [
    described({
      id: 'usage-cache',
      status: 'pass',
      required: false,
      message: cacheOn
        ? `Usage cache uses Redis under filevora:usage:v2: (TTL ${ttl}s).`
        : ttl === 0
          ? 'Usage cache is disabled (usage.cacheTtlSeconds=0).'
          : 'Usage cache is off until REDIS_URL is set.',
      code: 'OK',
      explanation:
        'GET /usage may cache aggregate reports briefly. Quota enforcement always reads the database.',
      fix: 'Set FILEVORA_USAGE_CACHE_TTL_SECONDS (default 30; 0 disables) and REDIS_URL.',
    }),
  ];
  const defaultQuota = config.defaults.tenantQuotaBytes;
  const quotaSet = typeof defaultQuota === 'number';
  checks.push(
    described({
      id: 'usage-quota',
      status: quotaSet ? 'pass' : 'warn',
      required: false,
      message: quotaSet
        ? `Default tenant quota is ${defaultQuota} bytes (FILEVORA_TENANT_QUOTA_BYTES). Hosts may override per request with policy().tenantQuotaBytes.`
        : 'No default tenant quota is set (FILEVORA_TENANT_QUOTA_BYTES). Per-tenant limits apply only when policy() returns tenantQuotaBytes. Doctor cannot see that callback.',
      code: quotaSet ? 'OK' : 'DOCTOR_QUOTA_UNSET',
      explanation:
        'Quota limits resolve policy first, then defaults.tenantQuotaBytes. null in policy means unlimited.',
      fix: 'Set FILEVORA_TENANT_QUOTA_BYTES and/or return tenantQuotaBytes from the HTTP policy() callback.',
    }),
  );
  return checks;
}

async function redisCheck(
  config: ResolvedConfig | undefined,
  env: NodeJS.ProcessEnv,
): Promise<DoctorCheck> {
  const url = env.REDIS_URL || config?.queue.redisUrl || '';
  if (!url) {
    return described({
      id: 'redis',
      status: 'fail',
      required: true,
      message: 'REDIS_URL is not set.',
      code: 'DOCTOR_REDIS_UNSET',
      explanation: 'Processing jobs run on BullMQ. A Redis URL is required.',
      fix: 'Set REDIS_URL to a Redis server, for example redis://127.0.0.1:6379.',
    });
  }
  const { Redis } = await import('ioredis');
  const client = new Redis(url, {
    connectTimeout: 800,
    maxRetriesPerRequest: 1,
    lazyConnect: true,
    retryStrategy: () => null,
    enableOfflineQueue: false,
  });
  client.on('error', () => undefined);
  client.on('connect', () => {
    (
      client as unknown as { stream?: { unref?: () => void } }
    ).stream?.unref?.();
  });
  try {
    await withTimeout(client.connect(), 1500);
    const pong = await withTimeout(client.ping(), 1500);
    if (pong !== 'PONG') throw new Error('no pong');
    const { Queue } = await import('bullmq');
    const { processingQueueName, queueScope } =
      await import('../queue/processing-queue.js');
    const queueConnection = new Redis(url, {
      connectTimeout: 800,
      maxRetriesPerRequest: 1,
      lazyConnect: true,
      retryStrategy: () => null,
      enableOfflineQueue: false,
    });
    queueConnection.on('error', () => undefined);
    queueConnection.on('connect', () => {
      (
        queueConnection as unknown as { stream?: { unref?: () => void } }
      ).stream?.unref?.();
    });
    const queue = new Queue(
      processingQueueName(
        config?.env ?? 'production',
        config ? queueScope(config) : undefined,
      ),
      { connection: queueConnection },
    );
    try {
      await withTimeout(queue.getJobCounts('waiting'), 2000);
    } finally {
      await queue.close().catch(() => undefined);
      queueConnection.disconnect();
    }
    return described({
      id: 'redis',
      status: 'pass',
      required: true,
      message: 'Redis answered and the BullMQ queue is readable.',
      code: 'OK',
      explanation:
        'PING succeeded and the processing queue accepted a status read.',
      fix: 'No change is required.',
    });
  } catch {
    return described({
      id: 'redis',
      status: 'fail',
      required: true,
      message: 'Redis or the BullMQ queue did not answer.',
      code: 'DOCTOR_REDIS_UNREACHABLE',
      explanation:
        'The configured Redis URL did not complete PING and a queue read.',
      fix: 'Start Redis at REDIS_URL and confirm the port is reachable.',
    });
  } finally {
    client.disconnect();
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error('timeout'));
      },
    );
  });
}

async function scannerCheck(env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  if (env.FILEVORA_MALWARE_SCAN !== 'clamav') {
    return described({
      id: 'scanner',
      status: 'pass',
      required: false,
      message: 'Malware scanning is not configured.',
      code: 'OK',
      explanation:
        'FILEVORA_MALWARE_SCAN is unset, so uploads are not scanned.',
      fix: 'Set FILEVORA_MALWARE_SCAN=clamav when a clamd INSTREAM listener is available.',
    });
  }
  const host = env.FILEVORA_CLAMAV_HOST || '127.0.0.1';
  const port = Number(env.FILEVORA_CLAMAV_PORT || 3310);
  const open = await tcpOpen(host, port);
  return described({
    id: 'scanner',
    status: open ? 'pass' : 'fail',
    required: false,
    message: open
      ? `ClamAV accepts connections at ${host}:${port}.`
      : `ClamAV did not accept a connection at ${host}:${port}.`,
    code: open ? 'OK' : 'DOCTOR_SCANNER_UNREACHABLE',
    explanation: 'The adapter speaks clamd INSTREAM on that host and port.',
    fix: open
      ? 'No change is required.'
      : 'Start clamd and set FILEVORA_CLAMAV_HOST and FILEVORA_CLAMAV_PORT.',
  });
}

function tcpOpen(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(800);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function signingSecretCheck(config: ResolvedConfig): DoctorCheck {
  const missing =
    config.defaults.visibility !== 'public' &&
    config.signingSecrets.length === 0;
  if (!missing) {
    return described({
      id: 'signing',
      status: 'pass',
      required: false,
      message: 'A signing secret is configured.',
      code: 'OK',
      explanation:
        'FILEVORA_SIGNING_SECRET signs private delivery URLs. The first key signs and every key verifies.',
      fix: 'No change is required.',
    });
  }
  return described({
    id: 'signing',
    status: 'warn',
    required: false,
    message: 'Private delivery has no FILEVORA_SIGNING_SECRET.',
    code: 'DOCTOR_SIGNING_SECRET',
    explanation:
      'The default visibility is private, so downloads need an HMAC secret. Without one, each process invents a key and other processes cannot verify the URLs.',
    fix: 'Set FILEVORA_SIGNING_SECRET to a long random string. During rotation, keep the previous key in the comma-separated list.',
  });
}

/** Backlog size that implies the cleanup loop is not draining expired trash. */
const TRASH_EXPIRED_BACKLOG_WARN = 25;
/** Age past purge_after (ms) that implies the cleanup loop is stalled. */
const TRASH_EXPIRED_STALE_MS = 2 * 86_400_000;

async function trashChecks(config: ResolvedConfig): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  checks.push(
    described({
      id: 'trash',
      status: 'pass',
      required: false,
      message: config.trash.enabled
        ? `Trash is enabled. Retention is ${config.trash.retentionDays} day(s). DELETE soft-trashes.`
        : `Trash APIs are available. FILEVORA_TRASH_ENABLED is false (DELETE stays permanent). Retention days: ${config.trash.retentionDays}.`,
      code: 'OK',
      explanation:
        'trash.enabled only changes whether DELETE soft-trashes when the request omits policy.trashEnabled. Explicit trash, restore, purge, and empty-trash work in that case. policy.trashEnabled false refuses those explicit calls for that request.',
      fix: 'Set FILEVORA_TRASH_ENABLED=true to soft-trash on DELETE, or return trashEnabled from policy() per tenant. Set FILEVORA_TRASH_RETENTION_DAYS for the purge window.',
    }),
  );

  const needsDedicatedWorker =
    config.processing.mode === 'distributed' ||
    config.processing.spawn === 'never';
  if (config.trash.enabled && needsDedicatedWorker) {
    checks.push(
      described({
        id: 'trash-cleanup',
        status: 'warn',
        required: false,
        message:
          'Trash is enabled but this process does not auto-run the cleanup loop that purges expired trash.',
        code: 'DOCTOR_TRASH_CLEANUP',
        explanation:
          'Expired trash is purged by the BullMQ retention scheduler inside `filevora worker`, or by `filevora trash purge-expired` / `filevora cleanup`.',
        fix: 'Run `filevora worker` beside the host, or schedule `filevora trash purge-expired` / `filevora cleanup`.',
      }),
    );
  } else {
    checks.push(
      described({
        id: 'trash-cleanup',
        status: 'pass',
        required: false,
        message: config.trash.enabled
          ? 'Expired trash is purged by the worker cleanup loop (or CLI).'
          : 'Trash cleanup loop is optional while FILEVORA_TRASH_ENABLED is false.',
        code: 'OK',
        explanation:
          'The worker upserts a retention scheduler that purges expired trash even when retention.enabled is false.',
        fix: 'No change is required.',
      }),
    );
  }

  try {
    const sql = await openBackend(config);
    try {
      const now = new Date().toISOString();
      const rows = await sql.all<{
        n: number | string;
        oldest: string | null;
      }>(
        `SELECT COUNT(*) AS n, MIN(purge_after) AS oldest FROM files
         WHERE deleted_at IS NULL AND trashed_at IS NOT NULL
           AND purge_after IS NOT NULL AND purge_after <= ?`,
        [now],
      );
      const row = rows[0];
      const count = Number(row?.n ?? 0);
      const oldest = row?.oldest ?? null;
      const stale =
        oldest !== null &&
        Date.now() - Date.parse(oldest) >= TRASH_EXPIRED_STALE_MS;
      const large = count >= TRASH_EXPIRED_BACKLOG_WARN;
      if (count > 0 && (large || stale)) {
        checks.push(
          described({
            id: 'trash-expired-backlog',
            status: 'warn',
            required: false,
            message: stale
              ? `${count} expired trash file(s) waiting for purge; oldest purge_after is ${oldest}.`
              : `${count} expired trash file(s) waiting for purge.`,
            code: 'DOCTOR_TRASH_EXPIRED_BACKLOG',
            explanation:
              'A large or old expired-trash backlog usually means the worker cleanup loop is not running.',
            fix: 'Start `filevora worker`, or run `filevora trash purge-expired`.',
          }),
        );
      } else {
        checks.push(
          described({
            id: 'trash-expired-backlog',
            status: 'pass',
            required: false,
            message:
              count === 0
                ? 'No expired trash files are waiting for purge.'
                : `${count} expired trash file(s) are waiting for purge (within normal backlog).`,
            code: 'OK',
            explanation:
              'Expired trash is purged by the worker retention scheduler or by CLI.',
            fix: 'No change is required.',
          }),
        );
      }
    } finally {
      await sql.close();
    }
  } catch {
    checks.push(
      described({
        id: 'trash-expired-backlog',
        status: 'warn',
        required: false,
        message: 'Could not count expired trash files.',
        code: 'DOCTOR_TRASH_EXPIRED_BACKLOG',
        explanation:
          'The database was unreachable or the trash columns are missing.',
        fix: 'Check FILEVORA_DATABASE_URL and run npx filevora migrate.',
      }),
    );
  }

  return checks;
}

/**
 * Config-only. Does not open the database. Passes when the feature is off
 * and when it is on, so the default config stays green.
 */
function foldersCheck(config: ResolvedConfig): DoctorCheck {
  if (!config.defaults.folders) {
    return described({
      id: 'folders',
      status: 'pass',
      required: false,
      message: 'Folders are off. Folder routes return FOLDERS_DISABLED.',
      code: 'OK',
      explanation:
        'FILEVORA_FOLDERS defaults to false. A parent on create, or a folder route, returns FOLDERS_DISABLED and writes nothing. File ids and GET /files keep working.',
      fix: 'Set FILEVORA_FOLDERS=true when the host wants a folder tree. Run filevora migrate first.',
    });
  }
  return described({
    id: 'folders',
    status: 'pass',
    required: false,
    message:
      'Folders are on. filevora migrate has to have created filevora_folders. Existing files stay at the root until moved.',
    code: 'OK',
    explanation:
      'parent_id null is the root. Turning the flag on does not move existing files.',
    fix: 'Run filevora migrate if filevora_folders is missing. Move a file with PATCH /files/:fileId/parent.',
  });
}

async function webhookCheck(config: ResolvedConfig): Promise<DoctorCheck> {
  if (!config.webhooks.url) {
    return described({
      id: 'webhook',
      status: 'pass',
      required: false,
      message: 'No completion webhook is configured.',
      code: 'OK',
      explanation: 'FILEVORA_WEBHOOK_URL is unset. Progress stays on SSE.',
      fix: 'Set FILEVORA_WEBHOOK_URL and FILEVORA_WEBHOOK_SECRET to enable webhooks.',
    });
  }
  if (!config.webhooks.secret) {
    return described({
      id: 'webhook',
      status: 'fail',
      required: false,
      message: 'The webhook URL has no secret.',
      code: 'DOCTOR_WEBHOOK_SECRET',
      explanation: 'Signed delivery needs a secret.',
      fix: 'Set FILEVORA_WEBHOOK_SECRET to a long random string.',
    });
  }
  try {
    await assertWebhookUrl(config.webhooks.url, config);
    return described({
      id: 'webhook',
      status: 'pass',
      required: false,
      message: 'The webhook URL passed the SSRF checks.',
      code: 'OK',
      explanation: 'The target uses the same address rules as URL import.',
      fix: 'No change is required.',
    });
  } catch (error) {
    const message = isFileSdkError(error)
      ? error.message
      : 'The webhook URL was rejected.';
    return described({
      id: 'webhook',
      status: 'fail',
      required: false,
      message,
      code: 'DOCTOR_WEBHOOK_INVALID',
      explanation: message,
      fix: 'Use an https URL. Localhost needs FILEVORA_WEBHOOKS_ALLOW_LOOPBACK=true.',
    });
  }
}

const DAY_MS = 86_400_000;
/** Match jobs/reconcile.ts LOST_TIMEOUT_MARGIN_SECONDS. */
const JOB_LOST_TIMEOUT_MARGIN_SECONDS = 60;
/** Failed jobs in 24h that imply systemic processing problems. */
const JOBS_FAILED_24H_WARN = 25;
/** Lost job rows that imply reconciliation is finding stuck work. */
const JOBS_LOST_WARN = 10;
/** BullMQ failed-set size that is large relative to retention. */
const REDIS_FAILED_SET_WARN = 500;
/** Event-log rows that imply retention cleanup is not draining. */
const EVENTS_LOG_SIZE_WARN = 50_000;
/** Failed webhook deliveries in 24h when a URL is configured. */
const WEBHOOK_FAILED_24H_WARN = 3;

async function jobsAndEventsChecks(
  config: ResolvedConfig,
  env: NodeJS.ProcessEnv,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const now = Date.now();
  const cutoff24h = new Date(now - DAY_MS).toISOString();
  const stuckBefore = new Date(
    now -
      (config.queue.timeoutSeconds + JOB_LOST_TIMEOUT_MARGIN_SECONDS) * 1000,
  ).toISOString();

  try {
    const sql = await openBackend(config);
    try {
      const failedRows = await sql.all<{ n: number | string }>(
        `SELECT COUNT(*) AS n FROM filevora_jobs
         WHERE state = 'failed'
           AND COALESCE(finished_at, updated_at) >= ?`,
        [cutoff24h],
      );
      const failed24h = Number(failedRows[0]?.n ?? 0);
      checks.push(
        described({
          id: 'jobs-failed-24h',
          status: failed24h >= JOBS_FAILED_24H_WARN ? 'warn' : 'pass',
          required: false,
          message:
            failed24h === 0
              ? 'No failed jobs in the last 24 hours.'
              : `${failed24h} failed job(s) in the last 24 hours.`,
          code:
            failed24h >= JOBS_FAILED_24H_WARN ? 'DOCTOR_JOBS_FAILED_24H' : 'OK',
          explanation:
            'Terminal failures in filevora_jobs after attempts are exhausted.',
          fix:
            failed24h >= JOBS_FAILED_24H_WARN
              ? 'Inspect with `filevora jobs list --state failed`, then retry or reprocess after fixing the cause (for example FFmpeg).'
              : 'No change is required.',
        }),
      );

      const stuckRows = await sql.all<{ n: number | string }>(
        `SELECT COUNT(*) AS n FROM filevora_jobs
         WHERE state IN ('queued', 'running')
           AND COALESCE(started_at, updated_at, queued_at) <= ?`,
        [stuckBefore],
      );
      const stuck = Number(stuckRows[0]?.n ?? 0);
      checks.push(
        described({
          id: 'jobs-stuck',
          status: stuck > 0 ? 'warn' : 'pass',
          required: false,
          message:
            stuck === 0
              ? 'No stuck queued/running jobs beyond the processing timeout.'
              : `${stuck} queued/running job(s) older than the processing timeout (plus margin).`,
          code: stuck > 0 ? 'DOCTOR_JOBS_STUCK' : 'OK',
          explanation:
            'Reconciliation marks these lost when BullMQ is missing them or the worker lease timed out.',
          fix:
            stuck > 0
              ? 'Confirm `filevora worker` is running, then wait for reconcile or retry lost jobs.'
              : 'No change is required.',
        }),
      );

      const lostRows = await sql.all<{ n: number | string }>(
        `SELECT COUNT(*) AS n FROM filevora_jobs WHERE state = 'lost'`,
      );
      const lost = Number(lostRows[0]?.n ?? 0);
      checks.push(
        described({
          id: 'jobs-lost',
          status: lost >= JOBS_LOST_WARN ? 'warn' : 'pass',
          required: false,
          message:
            lost === 0
              ? 'No lost jobs in the host database.'
              : `${lost} lost job(s) in the host database.`,
          code: lost >= JOBS_LOST_WARN ? 'DOCTOR_JOBS_LOST' : 'OK',
          explanation:
            'lost means reconciliation could not find the BullMQ job or the job timed out. Lost jobs are retryable.',
          fix:
            lost >= JOBS_LOST_WARN
              ? 'Retry with `filevora jobs retry --failed` or `files.retryJob` after the worker is healthy.'
              : 'No change is required.',
        }),
      );

      const eventRows = await sql.all<{
        n: number | string;
        oldest: string | null;
      }>(
        `SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM filevora_events`,
      );
      const eventCount = Number(eventRows[0]?.n ?? 0);
      const oldestEvent = eventRows[0]?.oldest ?? null;
      const oldestAgeMs =
        oldestEvent !== null ? now - Date.parse(oldestEvent) : 0;
      const oldestBeyondRetention =
        oldestEvent !== null &&
        Number.isFinite(oldestAgeMs) &&
        oldestAgeMs > config.events.retentionDays * DAY_MS;
      const eventsLarge = eventCount >= EVENTS_LOG_SIZE_WARN;
      const eventsWarn = oldestBeyondRetention || eventsLarge;
      const oldestLabel =
        oldestEvent === null
          ? 'none'
          : `${Math.max(0, Math.floor(oldestAgeMs / DAY_MS))} day(s) old`;
      checks.push(
        described({
          id: 'events-log',
          status: eventsWarn ? 'warn' : 'pass',
          required: false,
          message:
            eventCount === 0
              ? 'Event log is empty.'
              : `Event log has ${eventCount} row(s); oldest is ${oldestLabel} (retention ${config.events.retentionDays} day(s)).`,
          code: eventsWarn ? 'DOCTOR_EVENTS_LOG' : 'OK',
          explanation:
            'filevora_events is pruned by the worker retention scheduler using FILEVORA_EVENTS_RETENTION_DAYS.',
          fix: eventsWarn
            ? 'Start `filevora worker`, or run cleanup so old events are pruned. Consumers past retention get EVENTS_CURSOR_EXPIRED.'
            : 'No change is required.',
        }),
      );

      if (config.webhooks.url) {
        const webhookFailedRows = await sql.all<{ n: number | string }>(
          `SELECT COUNT(*) AS n FROM filevora_jobs
           WHERE type = 'webhook' AND state = 'failed'
             AND COALESCE(finished_at, updated_at) >= ?`,
          [cutoff24h],
        );
        const webhookFailed = Number(webhookFailedRows[0]?.n ?? 0);
        checks.push(
          described({
            id: 'webhook-delivery',
            status: webhookFailed >= WEBHOOK_FAILED_24H_WARN ? 'warn' : 'pass',
            required: false,
            message:
              webhookFailed === 0
                ? 'No failed webhook delivery jobs in the last 24 hours.'
                : `${webhookFailed} failed webhook delivery job(s) in the last 24 hours.`,
            code:
              webhookFailed >= WEBHOOK_FAILED_24H_WARN
                ? 'DOCTOR_WEBHOOK_DELIVERY'
                : 'OK',
            explanation:
              'Webhook delivery is driven from the event outbox. Failures appear as type=webhook jobs.',
            fix:
              webhookFailed >= WEBHOOK_FAILED_24H_WARN
                ? 'Check FILEVORA_WEBHOOK_URL reachability and signature verification on the receiver. Retry failed webhook jobs after fixing the endpoint.'
                : 'No change is required.',
          }),
        );
      } else {
        checks.push(
          described({
            id: 'webhook-delivery',
            status: 'pass',
            required: false,
            message:
              'Webhook delivery is not configured (no FILEVORA_WEBHOOK_URL).',
            code: 'OK',
            explanation:
              'Lifecycle events still go to the event log. Set a webhook URL when push delivery is needed.',
            fix: 'No change is required.',
          }),
        );
      }
    } finally {
      await sql.close();
    }
  } catch {
    for (const id of [
      'jobs-failed-24h',
      'jobs-stuck',
      'jobs-lost',
      'events-log',
      'webhook-delivery',
    ] as const) {
      checks.push(
        described({
          id,
          status: 'warn',
          required: false,
          message: 'Could not query job or event tables for doctor checks.',
          code: 'DOCTOR_JOBS_EVENTS_UNREACHABLE',
          explanation:
            'The database was unreachable or filevora_jobs / filevora_events are missing.',
          fix: 'Check FILEVORA_DATABASE_URL and run npx filevora migrate.',
        }),
      );
    }
  }

  checks.push(await redisFailedSetCheck(config, env));
  return checks;
}

async function redisFailedSetCheck(
  config: ResolvedConfig,
  env: NodeJS.ProcessEnv,
): Promise<DoctorCheck> {
  const url = env.REDIS_URL || config.queue.redisUrl || '';
  const retentionDays = config.jobs.failedRetentionDays;
  if (!url) {
    return described({
      id: 'jobs-redis-failed',
      status: 'warn',
      required: false,
      message: 'Redis failed-set was not checked because REDIS_URL is unset.',
      code: 'DOCTOR_REDIS_UNSET',
      explanation:
        'BullMQ failed jobs are retained for FILEVORA_JOB_FAILED_RETENTION_DAYS.',
      fix: 'Set REDIS_URL so doctor can compare the failed set to retention.',
    });
  }
  const { Redis } = await import('ioredis');
  const { Queue } = await import('bullmq');
  const { processingQueueName, queueScope } =
    await import('../queue/processing-queue.js');
  const connection = new Redis(url, {
    connectTimeout: 800,
    maxRetriesPerRequest: 1,
    lazyConnect: true,
    retryStrategy: () => null,
    enableOfflineQueue: false,
  });
  connection.on('error', () => undefined);
  connection.on('connect', () => {
    (
      connection as unknown as { stream?: { unref?: () => void } }
    ).stream?.unref?.();
  });
  const queue = new Queue(processingQueueName(config.env, queueScope(config)), {
    connection,
  });
  try {
    const counts = await withTimeout(queue.getJobCounts('failed'), 2000);
    const failedCount = counts.failed ?? 0;
    let oldestAgeMs = 0;
    if (failedCount > 0) {
      const failedJobs = await withTimeout(
        queue.getJobs(['failed'], 0, 0, true),
        2000,
      );
      const finished = failedJobs[0]?.finishedOn;
      if (typeof finished === 'number' && Number.isFinite(finished)) {
        oldestAgeMs = Date.now() - finished;
      }
    }
    const olderThanRetention =
      oldestAgeMs > retentionDays * DAY_MS && failedCount > 0;
    const large = failedCount >= REDIS_FAILED_SET_WARN;
    const warn = olderThanRetention || large;
    const ageLabel =
      failedCount === 0
        ? 'empty'
        : oldestAgeMs > 0
          ? `oldest sampled ~${Math.max(0, Math.floor(oldestAgeMs / DAY_MS))} day(s)`
          : 'age unknown';
    return described({
      id: 'jobs-redis-failed',
      status: warn ? 'warn' : 'pass',
      required: false,
      message: `BullMQ failed set has ${failedCount} job(s) (${ageLabel}); retention is ${retentionDays} day(s).`,
      code: warn ? 'DOCTOR_JOBS_REDIS_FAILED' : 'OK',
      explanation:
        'removeOnFail age follows FILEVORA_JOB_FAILED_RETENTION_DAYS. Durable history stays in filevora_jobs.',
      fix: warn
        ? 'Confirm workers use the current SDK so removeOnFail is aged. Durable history is in the host database.'
        : 'No change is required.',
    });
  } catch {
    return described({
      id: 'jobs-redis-failed',
      status: 'warn',
      required: false,
      message: 'Could not read the BullMQ failed set.',
      code: 'DOCTOR_JOBS_REDIS_FAILED',
      explanation:
        'Redis or the processing queue did not answer a failed-set read.',
      fix: 'Start Redis at REDIS_URL and confirm the port is reachable.',
    });
  } finally {
    await queue.close().catch(() => undefined);
    connection.disconnect();
  }
}

/** `NODE_OPTIONS` preloads a module (`--import`, `--require`/`-r`, `--loader`). */
const NODE_OPTIONS_PRELOAD =
  /(?:^|\s)(?:--import|--require|-r|--loader|--experimental-loader)(?:[=\s]|$)/;

const OTEL_EXPERIMENTAL =
  'Telemetry is experimental (ADR 0037). The doctor checks the process it runs in.';

/**
 * Experimental OpenTelemetry checks (ADR 0037): API presence, registered
 * providers, privacy flags, and the worker setup. Never required, never
 * change `ok`, and never print paths or URLs (setup modules by basename).
 */
const MCP_EXPERIMENTAL = 'Experimental MCP.';

/**
 * `filevora mcp` checks (ADR 0038), all optional. They never print the
 * tenant, principal, owner, or upload root value.
 */
function mcpChecks(
  options: CreateFilesOptions,
  config: ResolvedConfig | undefined,
  env: NodeJS.ProcessEnv,
): DoctorCheck[] {
  let mcp: ResolvedMcp;
  try {
    mcp = config?.mcp ?? resolveMcpConfig(options, env);
  } catch {
    // The config check already reports the invalid MCP options.
    return [];
  }
  const production = (config?.env ?? env.FILEVORA_ENV) === 'production';
  return [
    mcpSdkCheck(mcp),
    mcpIdentityCheck(mcp),
    mcpScopesCheck(mcp),
    mcpDeliveryCheck(
      mcp,
      config?.publicBaseUrl ??
        options.publicBaseUrl ??
        env.FILEVORA_PUBLIC_BASE_URL,
      Boolean(
        config
          ? config.signingSecrets.length > 0
          : options.signingSecret ||
              options.signingSecrets?.length ||
              env.FILEVORA_SIGNING_SECRET?.trim(),
      ),
      (config?.env ?? env.FILEVORA_ENV) === 'test',
    ),
    mcpUploadRootCheck(mcp, production),
  ];
}

/**
 * The stdio delivery tools mint links on `FILEVORA_PUBLIC_BASE_URL`; without
 * an absolute http(s) URL they answer INVALID_CONFIG. The links validate only
 * at a files handler with the same `FILEVORA_SIGNING_SECRET`; without one the
 * MCP process signs with a random key (outside production), so every link
 * fails with DELIVERY_BAD_SIGNATURE. Never prints the URL or the secret.
 */
function mcpDeliveryCheck(
  mcp: ResolvedMcp,
  publicBaseUrl: string | undefined,
  hasSigningSecret: boolean,
  testEnv: boolean,
): DoctorCheck {
  if (!mcp.scopes.includes('delivery')) {
    return described({
      id: 'mcp-delivery',
      status: 'pass',
      required: false,
      message: 'delivery scope not granted: no delivery tools',
      code: 'OK',
      explanation: `${MCP_EXPERIMENTAL} get_delivery_url and get_hls_url are registered only with the delivery scope.`,
      fix: 'No change is required.',
    });
  }
  let usable: boolean;
  try {
    const parsed = new URL(publicBaseUrl ?? '');
    usable =
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash;
  } catch {
    usable = false;
  }
  if (usable && !hasSigningSecret && !testEnv) {
    return described({
      id: 'mcp-delivery',
      status: 'warn',
      required: false,
      message:
        'delivery scope granted, but FILEVORA_SIGNING_SECRET is not set: links minted by filevora mcp will not validate at the files handler',
      code: 'DOCTOR_MCP_SIGNING_SECRET',
      explanation: `${MCP_EXPERIMENTAL} The files handler verifies delivery links with its FILEVORA_SIGNING_SECRET. Without the same secret, filevora mcp signs with a random key outside production (links fail with DELIVERY_BAD_SIGNATURE) and its delivery tools answer INVALID_CONFIG in production.`,
      fix: "Pass the app's own FILEVORA_SIGNING_SECRET in the MCP server environment (the client's env block), or drop the delivery scope.",
    });
  }
  return described({
    id: 'mcp-delivery',
    status: usable ? 'pass' : 'warn',
    required: false,
    message: usable
      ? 'delivery links use the configured public base URL'
      : 'delivery scope granted, but FILEVORA_PUBLIC_BASE_URL is not an absolute http(s) URL: filevora mcp delivery tools answer INVALID_CONFIG',
    code: usable ? 'OK' : 'DOCTOR_MCP_DELIVERY_BASE_URL',
    explanation: `${MCP_EXPERIMENTAL} get_delivery_url and get_hls_url of filevora mcp mint links on FILEVORA_PUBLIC_BASE_URL, which must point at the host's files handler (no credentials, query, or fragment). createFilesMcpHandler can pass deliveryBaseUrl instead.`,
    fix: usable
      ? 'No change is required.'
      : 'Set FILEVORA_PUBLIC_BASE_URL to the absolute URL of the files handler (for example https://app.example.com/api), or drop the delivery scope.',
  });
}

function mcpSdkCheck(mcp: ResolvedMcp): DoctorCheck {
  const sdk = mcpSdkInfo();
  if (sdk.installed) {
    return described({
      id: 'mcp-sdk',
      status: 'pass',
      required: false,
      message: `MCP server SDK ${sdk.version ?? '(unknown version)'} installed`,
      code: 'OK',
      explanation: `${MCP_EXPERIMENTAL} filevora mcp loads the optional MCP server SDK peer when it starts.`,
      fix: 'No change is required.',
    });
  }
  const wanted =
    mcp.tenant !== undefined || mcp.scopes.some((scope) => scope !== 'read');
  return described({
    id: 'mcp-sdk',
    status: wanted ? 'warn' : 'pass',
    required: false,
    message: wanted
      ? 'MCP server SDK not installed, but FILEVORA_MCP_* settings are configured'
      : 'MCP server SDK not installed; only needed for filevora mcp / createFilesMcpHandler',
    code: wanted ? 'DOCTOR_MCP_SDK' : 'OK',
    explanation: `${MCP_EXPERIMENTAL} The MCP server SDK is an optional peer dependency. Without it filevora mcp prints an install hint and exits 1.`,
    fix: wanted ? mcpSdkInstallHint() : 'No change is required.',
  });
}

function mcpIdentityCheck(mcp: ResolvedMcp): DoctorCheck {
  const configured = mcp.tenant !== undefined;
  return described({
    id: 'mcp-identity',
    status: 'pass',
    required: false,
    message: configured
      ? 'filevora mcp data tools use the configured tenant'
      : 'no FILEVORA_MCP_TENANT: filevora mcp serves diagnostic tools only; data tools return MCP_IDENTITY_REQUIRED.',
    code: 'OK',
    explanation: `${MCP_EXPERIMENTAL} The tenant, principal, and owner of filevora mcp come only from --tenant/--principal/--owner or FILEVORA_MCP_TENANT/PRINCIPAL/OWNER. Tools never accept tenantId, ownerId, or env arguments.`,
    fix: configured
      ? 'No change is required.'
      : 'No change is required unless you run filevora mcp for data tools: then start it with --tenant <id> or set FILEVORA_MCP_TENANT.',
  });
}

function mcpScopesCheck(mcp: ResolvedMcp): DoctorCheck {
  const elevated = mcp.scopes.filter((scope) => scope !== 'read');
  return described({
    id: 'mcp-scopes',
    status: elevated.length > 0 ? 'warn' : 'pass',
    required: false,
    message: `scopes: ${mcp.scopes.join(', ')}`,
    code: elevated.length > 0 ? 'DOCTOR_MCP_SCOPES' : 'OK',
    explanation:
      elevated.length > 0
        ? `${MCP_EXPERIMENTAL} The ${elevated.join(' and ')} scope lets an MCP client change files or mint delivery links. Grant it only to agents you trust with that tenant.`
        : `${MCP_EXPERIMENTAL} filevora mcp registers read tools only (least privilege).`,
    fix:
      elevated.length > 0
        ? 'Set FILEVORA_MCP_SCOPES=read (or --scopes read) unless the agent needs to write or share files.'
        : 'No change is required.',
  });
}

function mcpUploadRootCheck(
  mcp: ResolvedMcp,
  production: boolean,
): DoctorCheck {
  if (mcp.uploadRoot === undefined) {
    return described({
      id: 'mcp-upload-root',
      status: 'pass',
      required: false,
      message: 'upload_local_file disabled',
      code: 'OK',
      explanation: `${MCP_EXPERIMENTAL} Without FILEVORA_MCP_UPLOAD_ROOT the stdio server never reads local files.`,
      fix: 'No change is required.',
    });
  }
  let directory: boolean;
  try {
    // Same rule as `filevora mcp` at startup: an existing directory that is
    // not the file system root.
    const real = realpathSync(mcp.uploadRoot);
    directory = statSync(real).isDirectory() && parsePath(real).root !== real;
  } catch {
    directory = false;
  }
  if (!directory) {
    return described({
      id: 'mcp-upload-root',
      status: 'fail',
      required: false,
      message:
        'FILEVORA_MCP_UPLOAD_ROOT is not an existing directory (or is the file system root)',
      code: 'DOCTOR_MCP_UPLOAD_ROOT',
      explanation: `${MCP_EXPERIMENTAL} upload_local_file is registered only when the upload root names an existing directory.`,
      fix: 'Point FILEVORA_MCP_UPLOAD_ROOT (or --upload-root) at an existing directory other than the file system root, or unset it.',
    });
  }
  return described({
    id: 'mcp-upload-root',
    status: production ? 'warn' : 'pass',
    required: false,
    message: production
      ? 'upload_local_file enabled in production'
      : 'upload_local_file enabled',
    code: production ? 'DOCTOR_MCP_UPLOAD_ROOT' : 'OK',
    explanation: `${MCP_EXPERIMENTAL} An MCP client can upload any regular file inside the upload root.`,
    fix: production
      ? 'Unset FILEVORA_MCP_UPLOAD_ROOT on production hosts unless an operator runs filevora mcp there on purpose.'
      : 'No change is required.',
  });
}

async function telemetryChecks(
  config: ResolvedConfig | undefined,
  env: NodeJS.ProcessEnv,
): Promise<DoctorCheck[]> {
  const { describeTelemetry } = await import('../telemetry/index.js');
  const settings = config?.telemetry;
  const state = describeTelemetry(settings);
  const checks: DoctorCheck[] = [otelApiCheck(settings, state)];
  if (!config || !settings) return checks;
  checks.push(otelProvidersCheck(settings, state));
  checks.push(otelPrivacyCheck(settings));
  checks.push(await otelWorkerSetupCheck(config, state, env));
  return checks;
}

function otelApiCheck(
  settings: ResolvedConfig['telemetry'] | undefined,
  state: TelemetryDescription,
): DoctorCheck {
  if (state.apiInstalled) {
    return described({
      id: 'otel-api',
      status: 'pass',
      required: false,
      message: `@opentelemetry/api ${state.apiVersion ?? '(unknown version)'} installed`,
      code: 'OK',
      explanation:
        settings?.enabled === false
          ? `${OTEL_EXPERIMENTAL} telemetry.enabled is false (FILEVORA_OTEL_ENABLED), so Filevora never loads the API.`
          : `${OTEL_EXPERIMENTAL} Filevora resolves the optional peer @opentelemetry/api and records spans and metrics through the providers the host registers.`,
      fix: 'No change is required.',
    });
  }
  const wanted =
    settings?.enabled !== false &&
    Boolean(
      settings?.tracerProvider ||
      settings?.meterProvider ||
      settings?.setupModule,
    );
  return described({
    id: 'otel-api',
    status: wanted ? 'warn' : 'pass',
    required: false,
    message: wanted
      ? '@opentelemetry/api not installed'
      : '@opentelemetry/api not installed; telemetry is a no-op',
    code: wanted ? 'DOCTOR_OTEL_API' : 'OK',
    explanation: wanted
      ? `${OTEL_EXPERIMENTAL} The telemetry options set providers or a worker setup module, but @opentelemetry/api does not resolve from Filevora, so every span and metric is a no-op.`
      : `${OTEL_EXPERIMENTAL} Without the optional peer @opentelemetry/api every instrumentation call is a no-op.`,
    fix: wanted
      ? 'Install @opentelemetry/api (^1.9.0) next to filevora, for example npm install @opentelemetry/api.'
      : 'No change is required. Install @opentelemetry/api and an OpenTelemetry SDK to export traces and metrics.',
  });
}

function otelProvidersCheck(
  settings: ResolvedConfig['telemetry'],
  state: TelemetryDescription,
): DoctorCheck {
  const both = state.tracerRegistered && state.meterRegistered;
  const message = `tracer: ${state.tracerRegistered ? 'registered' : 'none'}; meter: ${state.meterRegistered ? 'registered' : 'none'}`;
  if (!settings.enabled || !state.apiInstalled) {
    return described({
      id: 'otel-providers',
      status: 'pass',
      required: false,
      message: settings.enabled
        ? `${message} (@opentelemetry/api not installed)`
        : `${message} (telemetry.enabled is false)`,
      code: 'OK',
      explanation: `${OTEL_EXPERIMENTAL} Telemetry is off in this process, so no provider is used.`,
      fix: 'No change is required.',
    });
  }
  return described({
    id: 'otel-providers',
    status: both ? 'pass' : 'warn',
    required: false,
    message,
    code: both ? 'OK' : 'DOCTOR_OTEL_PROVIDERS',
    explanation: `${OTEL_EXPERIMENTAL} Filevora never registers providers: the host registers an OpenTelemetry SDK or passes telemetry.tracerProvider and telemetry.meterProvider. npx filevora doctor runs in a fresh process, which usually has none unless it is started with node --import ./otel-setup.mjs; files.doctor() and GET /health report the host process. A provider whose class name starts with Noop appears to be the API no-op.`,
    fix: both
      ? 'No change is required.'
      : 'Register an OpenTelemetry SDK before createFiles (for example node --import ./otel-setup.mjs), or pass telemetry.tracerProvider and telemetry.meterProvider. Set FILEVORA_OTEL_ENABLED=false to turn telemetry off.',
  });
}

function otelPrivacyCheck(settings: ResolvedConfig['telemetry']): DoctorCheck {
  return described({
    id: 'otel-privacy',
    status: 'pass',
    required: false,
    message: `recordIds=${settings.recordIds}, recordTenant=${settings.recordTenant}, metricTenantAttribute=${settings.metricTenantAttribute}, segmentSpans=${settings.segmentSpans}, propagateWebhooks=${settings.propagateWebhooks}`,
    code: 'OK',
    explanation: `${OTEL_EXPERIMENTAL} recordIds puts file and job ids on spans; recordTenant puts tenant ids on spans; metricTenantAttribute adds the tenant id to metric points (one series per tenant); segmentSpans traces every HLS segment; propagateWebhooks sends traceparent to webhook receivers. Tokens, URLs, object keys, filenames, and secrets are never recorded.`,
    fix: 'No change is required. Set the FILEVORA_OTEL_* variables or the telemetry options to change a flag.',
  });
}

async function otelWorkerSetupCheck(
  config: ResolvedConfig,
  state: TelemetryDescription,
  env: NodeJS.ProcessEnv,
): Promise<DoctorCheck> {
  const settings = config.telemetry;
  const mode = config.processing.mode;
  const preload = NODE_OPTIONS_PRELOAD.test(env.NODE_OPTIONS ?? '');
  const active =
    settings.enabled &&
    state.apiInstalled &&
    (state.tracerRegistered || state.meterRegistered);
  const pass = (message: string, explanation: string) =>
    described({
      id: 'otel-worker-setup',
      status: 'pass',
      required: false,
      message,
      code: 'OK',
      explanation: `${OTEL_EXPERIMENTAL} ${explanation}`,
      fix: 'No change is required.',
    });
  if (mode === 'sync') {
    return pass(
      'worker runs in-process',
      'processing.mode is sync: jobs run in this process with its providers.',
    );
  }
  if (!settings.enabled) {
    return pass(
      'telemetry is disabled',
      'telemetry.enabled is false, so the worker needs no telemetry setup.',
    );
  }
  let setupName: string | undefined;
  if (settings.setupModule) {
    const { resolveSetupModule } = await import('../telemetry/setup-loader.js');
    try {
      setupName = basename(
        fileURLToPath(resolveSetupModule(settings.setupModule)),
      );
    } catch (error) {
      const detail =
        error instanceof Error
          ? error.message
          : 'the setup module does not resolve';
      return described({
        id: 'otel-worker-setup',
        status: 'warn',
        required: false,
        message: `telemetry.setupModule does not resolve: ${detail}`,
        code: 'DOCTOR_OTEL_SETUP_MODULE',
        explanation: `${OTEL_EXPERIMENTAL} The worker imports telemetry.setupModule (FILEVORA_TELEMETRY_SETUP) before it starts. A path relative to the working directory, an absolute path, or a file: URL is accepted; package names are not. An embedded worker then starts without it and records nothing.`,
        fix: 'Point FILEVORA_TELEMETRY_SETUP (or --telemetry-setup) at an existing setup module, for example ./otel-setup.mjs.',
      });
    }
  }
  if (setupName && preload) {
    return described({
      id: 'otel-worker-setup',
      status: 'warn',
      required: false,
      message: `worker setup module ${setupName} and a NODE_OPTIONS preload are both set`,
      code: 'DOCTOR_OTEL_DOUBLE_SETUP',
      explanation: `${OTEL_EXPERIMENTAL} The worker inherits NODE_OPTIONS and also imports the setup module, so an OpenTelemetry SDK may start twice (duplicate exporters, or a second global registration that the API refuses).`,
      fix: 'Use one mechanism: either FILEVORA_TELEMETRY_SETUP / --telemetry-setup or NODE_OPTIONS=--import, not both.',
    });
  }
  if (setupName) {
    return pass(
      `worker setup module: ${setupName}`,
      'The worker imports the setup module before it starts, so job spans continue the request traces.',
    );
  }
  if (preload) {
    return pass(
      'NODE_OPTIONS preload detected',
      'The worker inherits NODE_OPTIONS; the preload is assumed to register the OpenTelemetry SDK.',
    );
  }
  if (!active) {
    return pass(
      'no worker setup module; telemetry is not active in this process',
      'No provider is registered here, so this process has no traces to continue in the worker. Run the doctor in the process that registers the SDK (files.doctor(), GET /health) to check the worker setup.',
    );
  }
  // `worker` mode with autospawn off runs jobs in separate `filevora worker`
  // processes, like `distributed`.
  const embedded = mode === 'worker' && config.processing.spawn !== 'never';
  return described({
    id: 'otel-worker-setup',
    status: 'warn',
    required: false,
    message: embedded
      ? 'telemetry is active here but the embedded worker has no setup module'
      : 'telemetry is active here but no worker setup module is configured',
    code: 'DOCTOR_OTEL_WORKER_SETUP',
    explanation: embedded
      ? `${OTEL_EXPERIMENTAL} Jobs run in a child process that does not inherit the providers of this process, so job, processing, and storage spans and metrics are lost and traces break at the queue.`
      : `${OTEL_EXPERIMENTAL} Jobs run in filevora worker processes, which need their own OpenTelemetry setup or traces break at the queue. The doctor cannot see the flags of other processes: ignore this warning when every worker already starts with --telemetry-setup or NODE_OPTIONS=--import.`,
    fix: 'Set FILEVORA_TELEMETRY_SETUP=./otel-setup.mjs (or telemetry.setupModule; filevora worker --telemetry-setup ./otel-setup.mjs for standalone workers), or start the workers with NODE_OPTIONS=--import=./otel-setup.mjs.',
  });
}
