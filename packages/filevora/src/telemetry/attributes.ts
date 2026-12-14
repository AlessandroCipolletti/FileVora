import { redactString } from '../redact.js';
import { TELEMETRY_ATTRIBUTES, type TelemetryAttributeKey } from './catalog.js';
import type { ResolvedTelemetry } from './types.js';

export type AttrValue = string | number | boolean;
export type AttrInput = Partial<
  Record<TelemetryAttributeKey, AttrValue | undefined | null>
>;

type AttributeSpec = (typeof TELEMETRY_ATTRIBUTES)[number];

/** Thrown only in `env: 'test'` for a key missing from the catalog. Never swallowed by the facade. */
export class TelemetryAttributeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TelemetryAttributeError';
  }
}

const SPECS = new Map<string, AttributeSpec>(
  TELEMETRY_ATTRIBUTES.map((spec) => [spec.key, spec]),
);

function gateOpen(
  gate: AttributeSpec['gate'] | AttributeSpec['metricGate'],
  settings: ResolvedTelemetry,
): boolean {
  if (gate === undefined) return true;
  return settings[gate] === true;
}

function validValue(spec: AttributeSpec, value: unknown): AttrValue | null {
  switch (spec.type) {
    case 'boolean':
      return typeof value === 'boolean' ? value : null;
    case 'int':
      return typeof value === 'number' && Number.isSafeInteger(value)
        ? value
        : null;
    case 'double':
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    case 'string': {
      if (typeof value !== 'string') return null;
      if ('values' in spec && spec.values) {
        return (spec.values as readonly string[]).includes(value)
          ? value
          : null;
      }
      if ('pattern' in spec && spec.pattern && !spec.pattern.test(value)) {
        return null;
      }
      // A value that looks like a secret (or would be truncated) is dropped,
      // not rewritten: `wh_job_[redacted]` would no longer match the key's
      // shape. Random ids collide with the secret patterns only rarely
      // (`createId` output starting with `sk-`), so the loss is negligible.
      return redactString(value) === value ? value : null;
    }
  }
}

function filter(
  input: AttrInput,
  settings: ResolvedTelemetry,
  env: string,
  where: 'spans' | 'metrics',
): Record<string, AttrValue> {
  const output: Record<string, AttrValue> = {};
  for (const key of Object.keys(input)) {
    const spec = SPECS.get(key);
    if (!spec) {
      if (env === 'test') {
        throw new TelemetryAttributeError(
          `Unknown telemetry attribute "${key}". Add it to src/telemetry/catalog.ts.`,
        );
      }
      continue;
    }
    const raw = input[key as TelemetryAttributeKey];
    if (raw === undefined || raw === null) continue;
    if (!spec[where]) continue;
    const gate =
      where === 'metrics' && 'metricGate' in spec && spec.metricGate
        ? spec.metricGate
        : spec.gate;
    if (!gateOpen(gate, settings)) continue;
    const value = validValue(spec, raw);
    if (value !== null) output[key] = value;
  }
  return output;
}

/** Span attributes after the allowlist, privacy gates, and value rules. */
export function spanAttributes(
  input: AttrInput,
  settings: ResolvedTelemetry,
  env: string,
): Record<string, AttrValue> {
  return filter(input, settings, env, 'spans');
}

/** Metric point attributes. Never ids; the tenant only with `metricTenantAttribute`. */
export function metricAttributes(
  input: AttrInput,
  settings: ResolvedTelemetry,
  env: string,
): Record<string, AttrValue> {
  return filter(input, settings, env, 'metrics');
}

export type TelemetryFileKind =
  'image' | 'video' | 'audio' | 'document' | 'text' | 'other';

const DOCUMENT_MIME =
  /^application\/(?:pdf|msword|rtf|vnd\.ms-|vnd\.openxmlformats-officedocument\.|vnd\.oasis\.opendocument\.)/;

/** Coarse kind for a MIME type. Never records the MIME type itself. */
export function fileKindOf(mime: string | null | undefined): TelemetryFileKind {
  if (!mime) return 'other';
  const type = mime.toLowerCase();
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('audio/')) return 'audio';
  if (DOCUMENT_MIME.test(type)) return 'document';
  if (type.startsWith('text/') || type === 'application/json') return 'text';
  return 'other';
}

/**
 * Host name of a URL for `server.address`: never the scheme, port, path,
 * query, fragment, or userinfo. `undefined` when the URL does not parse.
 */
export function hostnameOnly(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

/** HTTP status class for metrics. */
export function statusClass(
  status: number,
): '1xx' | '2xx' | '3xx' | '4xx' | '5xx' {
  if (status < 200) return '1xx';
  if (status < 300) return '2xx';
  if (status < 400) return '3xx';
  if (status < 500) return '4xx';
  return '5xx';
}
