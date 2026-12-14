const SECRET_KEY =
  /key|secret|token|password|authorization|credential|postgres|connectionstring|cookie/i;

/**
 * Credential-shaped substrings, replaced by `[redacted]` (case-sensitive, so
 * ordinary prose is left alone):
 * - API keys and tokens with a known prefix (OpenAI/Anthropic-style `sk-`,
 *   Google `AIza`, AWS access key ids `AKIA`/`ASIA`, GitHub `ghp_`/`github_pat_`),
 *   JSON Web Tokens, and `Bearer`/`Basic` authorization values;
 * - URL userinfo of any scheme: `user:password@`, a token as the user
 *   (`https://ghp_x@host`), a password that contains `@` (up to the last `@`
 *   of the authority) or `/` (a `host:port/@scope` path is kept).
 */
const SECRET_VALUE = new RegExp(
  [
    'sk-[A-Za-z0-9_-]{8,}',
    'AIza[0-9A-Za-z_-]{30,}',
    '(?:AKIA|ASIA)[0-9A-Z]{16}',
    'gh[pousr]_[A-Za-z0-9]{20,}',
    'github_pat_[A-Za-z0-9_]{20,}',
    'eyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}',
    // A token, not a word: 6+ characters with a digit or punctuation, or
    // 16+ letters ("Bearer tokens" in prose is kept).
    '[Bb]earer\\s+(?:(?=[A-Za-z0-9._~+/-]*[0-9._~+/-])[A-Za-z0-9._~+/-]{6,}|[A-Za-z]{16,})=*',
    // Base64 credentials: at least one digit or +/= (not a capitalised word).
    'Basic\\s+(?=[A-Za-z0-9+/]*[0-9+/=])[A-Za-z0-9+/]{8,}={0,2}',
    // Userinfo inside the authority (may contain `@`; ends at the last `@`).
    '[A-Za-z][A-Za-z0-9+.-]*://[^\\s/?#"\'<>]*@',
    // `user:password@` where the password contains `/` (not a `:port/` path).
    '[A-Za-z][A-Za-z0-9+.-]*://[^\\s/?#@:"\'<>]*:(?!\\d+(?:[/?#\\s]|$))[^\\s"\'<>]*@',
  ].join('|'),
  'g',
);

/**
 * `NAME=value`, `NAME: value`, and `"name":"value"` where the name says
 * secret, password, token, or API key (an env dump, a query string, or a JSON
 * body quoted in an error message). The name is kept, the value replaced.
 */
const SECRET_ASSIGNMENT =
  /\b([A-Za-z0-9_.-]*(?:secret|password|passwd|token|api[_-]?key|private[_-]?key)[A-Za-z0-9_.-]*"?\s*[=:]\s*"?)([^\s"'&,;}]{4,})/gi;

/** Replaces every credential-shaped substring of `value` (no length bound). */
export function redactSecrets(value: string): string {
  return value
    .replace(SECRET_VALUE, '[redacted]')
    .replace(SECRET_ASSIGNMENT, (match, name: string, secret: string) =>
      secret.startsWith('[redacted]') ? match : `${name}[redacted]`,
    );
}

/** Environment variable names whose value is a secret (exact-value scrubbing). */
const SECRET_ENV_NAME =
  /SECRET|PASSWORD|PASSWD|TOKEN|API_KEY|PRIVATE_KEY|CREDENTIALS?$/i;
/** `key=value,key=value` header lists (`OTEL_EXPORTER_OTLP_HEADERS`). */
const HEADER_ENV_NAME = /_HEADERS$/i;
/** Shortest value scrubbed by exact match: shorter ones would hit ordinary text. */
const MIN_SECRET_LENGTH = 8;

/**
 * Long enough, and not a short plain word (a throwaway `filevora` password
 * would otherwise be scrubbed out of every manifest text).
 */
function looksSecret(value: string): boolean {
  if (value.length < MIN_SECRET_LENGTH) return false;
  return !(value.length < 12 && /^[A-Za-z]+$/.test(value));
}

/**
 * The secret values of a server environment, for exact-match scrubbing of
 * anything returned to an MCP client: values of secret-named variables
 * (`FILEVORA_SIGNING_SECRET`, `FILEVORA_S3_SECRET_ACCESS_KEY`,
 * `FILEVORA_GEMINI_API_KEY`, ...; comma-separated lists split) and the
 * password (or token user) of every URL-valued variable
 * (`FILEVORA_DATABASE_URL`, `REDIS_URL`, ...), and the header values of
 * `*_HEADERS` variables (`OTEL_EXPORTER_OTLP_HEADERS`). An access key id is not a
 * secret (presigned URLs carry it), so it is not collected.
 */
export function secretValues(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const found = new Set<string>();
  const add = (value: string | undefined): void => {
    if (!value) return;
    const trimmed = value.trim();
    if (!looksSecret(trimmed)) return;
    found.add(trimmed);
    // Also the percent-decoded form, as drivers echo it.
    try {
      const decoded = decodeURIComponent(trimmed);
      if (decoded !== trimmed && looksSecret(decoded)) found.add(decoded);
    } catch {
      // Not percent-encoded.
    }
  };
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    if (SECRET_ENV_NAME.test(name)) {
      add(value);
      for (const item of value.split(',')) add(item);
    }
    if (HEADER_ENV_NAME.test(name)) {
      for (const item of value.split(',')) {
        const header = item.slice(item.indexOf('=') + 1).trim();
        add(header);
        add(header.replace(/^(?:Bearer|Basic)\s+/i, ''));
      }
    }
    for (const match of value.matchAll(/[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+/g)) {
      try {
        const url = new URL(match[0]);
        add(url.password);
        // A token used as the user (`https://<token>@host`), not a plain name.
        if (!url.password && url.username.length >= 20) add(url.username);
      } catch {
        // Not a URL.
      }
    }
  }
  // Longest first, so a secret that contains another is replaced whole.
  return [...found].sort((a, b) => b.length - a.length);
}

/** Replaces every exact occurrence of a known secret value in `value`. */
export function scrubSecretValues(
  value: string,
  secrets: readonly string[],
): string {
  let out = value;
  for (const secret of secrets) {
    if (out.includes(secret)) out = out.split(secret).join('[redacted]');
  }
  return out;
}

/**
 * Applies `redactSecrets` (when `patterns` is true) and `scrubSecretValues`
 * to every string inside `value` (keys kept), without size bounds.
 */
export function scrubDeep(
  value: unknown,
  secrets: readonly string[],
  patterns: boolean,
  depth = 0,
): unknown {
  if (typeof value === 'string') {
    const redacted = patterns ? redactSecrets(value) : value;
    return scrubSecretValues(redacted, secrets);
  }
  if (depth > 64) return '[truncated]';
  if (Array.isArray(value))
    return value.map((item) => scrubDeep(item, secrets, patterns, depth + 1));
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>,
    )) {
      output[key] = scrubDeep(entry, secrets, patterns, depth + 1);
    }
    return output;
  }
  return value;
}

const MAX_STRING = 180;
const MAX_DEPTH = 6;
const MAX_KEYS = 40;

/**
 * Redact secrets from a value before it is logged, returned as error context,
 * or sent to an optional diagnostics explainer.
 */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return '[truncated]';
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null)
    return value;
  if (value === undefined) return undefined;
  if (Array.isArray(value))
    return value.slice(0, MAX_KEYS).map((item) => redactValue(item, depth + 1));
  if (typeof value === 'object') {
    const output: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>).slice(
      0,
      MAX_KEYS,
    );
    for (const [key, entry] of entries) {
      output[key] = SECRET_KEY.test(key)
        ? '[redacted]'
        : redactValue(entry, depth + 1);
    }
    return output;
  }
  return '[unsupported]';
}

/**
 * Like `redactValue`, but keeps every key, array item, and full string (no
 * size bounds): for whole reports such as `runDoctor()` returned over MCP,
 * where truncation would drop checks. Secret-named keys and credential-shaped
 * substrings are still replaced. Depth is bounded against cycles.
 */
export function redactReport(value: unknown, depth = 0): unknown {
  if (depth > 32) return '[truncated]';
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value))
    return value.map((item) => redactReport(item, depth + 1));
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>,
    )) {
      output[key] = SECRET_KEY.test(key)
        ? '[redacted]'
        : redactReport(entry, depth + 1);
    }
    return output;
  }
  return redactValue(value, depth);
}

/** Replace credential-shaped substrings. Bounded so error payloads stay small. */
export function redactString(value: string): string {
  const redacted = redactSecrets(value);
  if (redacted.length <= MAX_STRING) return redacted;
  return `${redacted.slice(0, MAX_STRING)}…`;
}
