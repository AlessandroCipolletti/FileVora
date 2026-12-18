import { ENV_OPTION_MAP } from '../../config/schema.js';
import { described, type DoctorCheck } from '../check.js';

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

const RENAMED_ENV_KEYS: Record<string, string> = {
  FILEVORA_UPLOAD_SESSION_TTL_SECONDS: 'FILEVORA_UPLOAD_TTL_SECONDS',
  FILEVORA_DESCRIBE_ASSETS: 'FILEVORA_DESCRIBE_FILES',
};

export function envVarsCheck(env: NodeJS.ProcessEnv): DoctorCheck {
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
