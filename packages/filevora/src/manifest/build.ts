import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ZodTypeAny } from 'zod';
import { CLI_COMMANDS } from '../cli/commands.js';
import {
  ENV_OPTION_MAP,
  envSchema,
  type EnvVarKey,
  filesOptionsSchema,
  MCP_SCOPES,
} from '../config/schema.js';
import { ERROR_CATALOG } from '../errors/catalog.js';
import { HTTP_ROUTES } from '../http/route-table.js';
import {
  MCP_ERROR_CODES,
  MCP_IDENTITY_REQUIRED_PREFIX,
  MCP_LIMITS_SPEC,
  MCP_NEVER_EXPOSED,
  MCP_PROTOCOL_VERSIONS,
  MCP_REMOVED_ARGUMENT_HINT,
  MCP_REMOVED_ARGUMENTS,
  MCP_RESOURCE_SPECS,
  MCP_SCOPE_DESCRIPTIONS,
  MCP_SERVER_NAME,
  MCP_SHARED_OUTPUT_SCHEMAS,
  MCP_TOOL_SPECS,
  MCP_TRANSPORTS,
  toolSpecs,
} from '../mcp/catalog.js';
import { mcpSdkPeer } from '../mcp/sdk.js';
import { PROGRESS_EVENT_FIELDS } from '../progress/event.js';
import {
  TELEMETRY_ATTRIBUTES,
  TELEMETRY_METRICS,
  TELEMETRY_SCOPE,
  TELEMETRY_SPAN_EVENTS,
  TELEMETRY_SPANS,
} from '../telemetry/catalog.js';
import { FILEVORA_VERSION } from '../version.js';

export interface ProductionUsageEntry {
  project: string;
  url: string;
  relationship: 'maintainer' | 'third_party';
  since: string;
  filevoraVersion: string;
  features: string[];
  verification: {
    method: 'manual' | 'endpoint';
    url?: string;
    lastVerified: string | null;
  };
}

export interface MaintenancePolicy {
  status: 'pre-1.0' | 'active' | 'maintenance';
  scope: string[];
  maintainers: number;
  response: string;
  supportedNode: string;
}

export const FEATURE_STATUSES = [
  'tested',
  'experimental',
  'not-implemented',
  'unsupported',
  'reserved',
] as const;

export type FeatureStatus = (typeof FEATURE_STATUSES)[number];

export interface ManifestHand {
  name: string;
  package: string;
  needsAccount: boolean;
  managedProvider: string;
  billing: string;
  accounts: string;
  hostedControlPlane: string;
  runtimes: Record<string, unknown>;
  features: Record<string, FeatureStatus>;
  productionUsage: ProductionUsageEntry[];
  maintenance: MaintenancePolicy;
  notes: string[];
}

function packageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
}

function zodType(schema: ZodTypeAny): { type: string; enum?: string[] } {
  const typeName = schema._def.typeName as string;
  if (
    typeName === 'ZodOptional' ||
    typeName === 'ZodNullable' ||
    typeName === 'ZodDefault'
  ) {
    return zodType(schema._def.innerType as ZodTypeAny);
  }
  if (typeName === 'ZodEffects')
    return zodType(schema._def.schema as ZodTypeAny);
  if (typeName === 'ZodEnum') {
    return { type: 'string', enum: schema._def.values as string[] };
  }
  if (typeName === 'ZodString') return { type: 'string' };
  if (typeName === 'ZodNumber') return { type: 'number' };
  if (typeName === 'ZodBoolean') return { type: 'boolean' };
  if (typeName === 'ZodArray')
    return { type: `${zodType(schema._def.type as ZodTypeAny).type}[]` };
  if (typeName === 'ZodRecord') return { type: 'record' };
  if (typeName === 'ZodObject') return { type: 'object' };
  if (typeName === 'ZodLiteral') return { type: 'literal' };
  if (typeName === 'ZodUnion' || typeName === 'ZodDiscriminatedUnion')
    return { type: 'union' };
  if (typeName === 'ZodAny' || typeName === 'ZodUnknown')
    return { type: 'unknown' };
  return { type: 'custom' };
}

function flattenOptions(
  schema: ZodTypeAny,
  prefix: string,
): Array<{ key: string; type: string; enum?: string[] }> {
  const typeName = schema._def.typeName as string;
  const inner =
    typeName === 'ZodEffects'
      ? (schema._def.schema as ZodTypeAny)
      : typeName === 'ZodOptional'
        ? (schema._def.innerType as ZodTypeAny)
        : schema;
  if ((inner._def.typeName as string) !== 'ZodObject') {
    const info = zodType(schema);
    return [
      {
        key: prefix,
        type: info.type,
        ...(info.enum ? { enum: info.enum } : {}),
      },
    ];
  }
  const shape = inner._def.shape() as Record<string, ZodTypeAny>;
  const rows: Array<{ key: string; type: string; enum?: string[] }> = [];
  for (const [key, value] of Object.entries(shape)) {
    const next = prefix ? `${prefix}.${key}` : key;
    const unwrapped =
      value._def.typeName === 'ZodOptional'
        ? (value._def.innerType as ZodTypeAny)
        : value;
    if ((unwrapped._def.typeName as string) === 'ZodObject') {
      rows.push(...flattenOptions(unwrapped, next));
      continue;
    }
    const info = zodType(value);
    rows.push({
      key: next,
      type: info.type,
      ...(info.enum ? { enum: info.enum } : {}),
    });
  }
  return rows;
}

function exportedSymbols(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  const names = new Set<string>();
  for (const match of text.matchAll(
    /export\s+(?:async\s+)?(?:function|const|class|type|interface)\s+([A-Za-z0-9_]+)/g,
  )) {
    if (match[1]) names.add(match[1]);
  }
  for (const match of text.matchAll(/export\s+(?:type\s+)?\{([^}]+)\}/g)) {
    for (const part of (match[1] ?? '').split(',')) {
      const name = part
        .trim()
        .replace(/^type\s+/, '')
        .split(/\s+as\s+/)
        .pop()
        ?.trim();
      if (name) names.add(name);
    }
  }
  return [...names].sort();
}

function deriveProductionVerified(
  usage: ProductionUsageEntry[],
  features: Record<string, string>,
): Record<string, { since: string; projects: string[] }> {
  const verified: Record<string, { since: string; projects: string[] }> = {};
  for (const entry of usage) {
    const projectId = entry.project
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    for (const feature of entry.features) {
      if (!(feature in features)) {
        throw new Error(
          `productionUsage entry ${entry.project} references unknown feature ${feature}.`,
        );
      }
      const existing = verified[feature];
      if (!existing) {
        verified[feature] = { since: entry.since, projects: [projectId] };
      } else {
        if (entry.since < existing.since) existing.since = entry.since;
        if (!existing.projects.includes(projectId)) {
          existing.projects.push(projectId);
          existing.projects.sort();
        }
      }
    }
  }
  return Object.fromEntries(
    Object.entries(verified).sort(([a], [b]) => a.localeCompare(b)),
  );
}

/**
 * The telemetry catalog as plain JSON (ADR 0037, experimental): span, span
 * event, metric, and attribute names from `src/telemetry/catalog.ts`.
 * Attribute patterns are written as their `RegExp` source.
 */
function telemetryCatalog(): Record<string, unknown> {
  return {
    scope: TELEMETRY_SCOPE.name,
    experimental: true,
    spans: TELEMETRY_SPANS.map((span) => ({
      name: span.name,
      kind: span.kind,
      description: span.description,
      attributes: [...span.attributes],
    })),
    spanEvents: TELEMETRY_SPAN_EVENTS.map((event) => ({
      name: event.name,
      description: event.description,
      attributes: [...event.attributes],
    })),
    metrics: TELEMETRY_METRICS.map((metric) => ({
      name: metric.name,
      instrument: metric.instrument,
      unit: metric.unit,
      description: metric.description,
      attributes: [...metric.attributes],
      ...(metric.buckets ? { buckets: [...metric.buckets] } : {}),
    })),
    attributes: TELEMETRY_ATTRIBUTES.map((attribute) => ({
      key: attribute.key,
      type: attribute.type,
      spans: attribute.spans,
      metrics: attribute.metrics,
      ...(attribute.gate ? { gate: attribute.gate } : {}),
      ...(attribute.metricGate ? { metricGate: attribute.metricGate } : {}),
      ...(attribute.values ? { values: [...attribute.values] } : {}),
      ...(attribute.pattern ? { pattern: attribute.pattern.source } : {}),
      description: attribute.description,
    })),
  };
}

const MCP_SCHEMA_REF_PREFIX = '#/catalog/mcp/schemas/';

/**
 * A tool's output schema with every shared fragment (`MCP_SHARED_OUTPUT_SCHEMAS`,
 * matched by identity) replaced by a `$ref` into `catalog.mcp.schemas`, so the
 * manifest lists `FileDetail`, `FileSummary`, and `Job` once.
 */
function withSchemaRefs(value: unknown): unknown {
  for (const [name, schema] of Object.entries(MCP_SHARED_OUTPUT_SCHEMAS)) {
    if (value === schema) return { $ref: `${MCP_SCHEMA_REF_PREFIX}${name}` };
  }
  if (Array.isArray(value)) return value.map(withSchemaRefs);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, withSchemaRefs(item)]),
    );
  }
  return value;
}

/**
 * The MCP catalog as plain JSON (ADR 0038): tools with scopes, operations,
 * annotations, and input/output schemas, resources, scopes, identity rules,
 * transports, limits, error codes, and the never-exposed list, all from
 * `src/mcp/catalog.ts`. The diagnostic tools and the stdio transport are
 * stable (`mcpServer`); everything marked `experimental` belongs to
 * `mcpDataTools` (ADR 0030).
 */
function mcpCatalog(): Record<string, unknown> {
  const sdk = mcpSdkPeer();
  return {
    experimental: true,
    features: { stable: 'mcpServer', experimental: 'mcpDataTools' },
    serverName: MCP_SERVER_NAME,
    protocolVersions: {
      modern: [...MCP_PROTOCOL_VERSIONS.modern],
      legacy: [...MCP_PROTOCOL_VERSIONS.legacy],
    },
    sdk: { package: sdk.package, peerRange: sdk.peerRange, optional: true },
    transports: MCP_TRANSPORTS,
    identity: {
      stdio: {
        flags: ['--tenant', '--principal', '--owner'],
        env: [
          'FILEVORA_MCP_TENANT',
          'FILEVORA_MCP_PRINCIPAL',
          'FILEVORA_MCP_OWNER',
        ],
        defaultPrincipal: ENV_OPTION_MAP.FILEVORA_MCP_PRINCIPAL.default,
      },
      http: { callback: 'authenticate', unauthenticatedStatus: 401 },
      missingErrorCode: 'MCP_IDENTITY_REQUIRED',
      listedDescriptionPrefix: MCP_IDENTITY_REQUIRED_PREFIX.trim(),
      removedArguments: [...MCP_REMOVED_ARGUMENTS],
      removedArgumentHint: MCP_REMOVED_ARGUMENT_HINT,
    },
    scopes: MCP_SCOPES.map((scope) => ({
      name: scope,
      default: scope === ENV_OPTION_MAP.FILEVORA_MCP_SCOPES.default,
      description: MCP_SCOPE_DESCRIPTIONS[scope],
      tools: toolSpecs({ mode: 'data', scopes: [scope], uploadRoot: true }).map(
        (spec) => spec.name,
      ),
      resources: MCP_RESOURCE_SPECS.filter((spec) => spec.scope === scope).map(
        (spec) => spec.uri,
      ),
    })),
    limits: MCP_LIMITS_SPEC,
    errorCodes: MCP_ERROR_CODES,
    schemas: MCP_SHARED_OUTPUT_SCHEMAS,
    tools: MCP_TOOL_SPECS.map((spec) => ({
      name: spec.name,
      title: spec.title,
      description: spec.description,
      mode: spec.mode,
      stability: spec.mode === 'diag' ? 'stable' : 'experimental',
      scope: spec.scope,
      operation: spec.operation,
      transports: [...spec.transports],
      experimental: spec.experimental,
      ...(spec.long ? { long: true } : {}),
      ...(spec.requiresUploadRoot ? { requiresUploadRoot: true } : {}),
      annotations: spec.annotations,
      inputSchema: spec.inputSchema,
      ...(spec.outputSchema
        ? { outputSchema: withSchemaRefs(spec.outputSchema) }
        : {}),
    })),
    resources: MCP_RESOURCE_SPECS.map((spec) => ({
      ...spec,
      stability: spec.experimental ? 'experimental' : 'stable',
    })),
    neverExposed: {
      tools: [...MCP_NEVER_EXPOSED.tools],
      operations: [...MCP_NEVER_EXPOSED.operations],
    },
  };
}

export function buildManifest(hand: ManifestHand): Record<string, unknown> {
  const allowedStatuses = new Set<string>(FEATURE_STATUSES);
  for (const [feature, status] of Object.entries(hand.features)) {
    if (!allowedStatuses.has(status)) {
      throw new Error(
        `Feature ${feature} has invalid status ${String(status)}. Allowed: ${FEATURE_STATUSES.join(', ')}.`,
      );
    }
  }
  const envShape = envSchema.shape as Record<string, ZodTypeAny>;
  const envKeys = Object.keys(envShape).sort() as EnvVarKey[];
  for (const key of envKeys) {
    if (!(key in ENV_OPTION_MAP)) {
      throw new Error(`ENV_OPTION_MAP is missing ${key}.`);
    }
  }
  const pkg = JSON.parse(
    readFileSync(path.join(packageRoot(), 'package.json'), 'utf8'),
  ) as { exports: Record<string, unknown> };
  const imports = Object.keys(pkg.exports)
    .map((key) => (key === '.' ? 'filevora' : `filevora${key.slice(1)}`))
    .sort();
  const src = path.join(packageRoot(), 'src');
  const entryByExport: Record<string, string> = {
    'filevora/server': 'server/index.ts',
    'filevora/client': 'client/index.ts',
    'filevora/http': 'http/index.ts',
    'filevora/worker': 'worker/index.ts',
    'filevora/types': 'types/index.ts',
    'filevora/testing': 'testing/index.ts',
    'filevora/manifest': 'manifest/index.ts',
    'filevora/mcp': 'mcp/index.ts',
  };
  const exportsCatalog = imports
    .filter((name) => entryByExport[name])
    .map((name) => ({
      module: name,
      symbols: exportedSymbols(path.join(src, entryByExport[name] ?? '')),
    }));
  return {
    schemaVersion: 2,
    name: hand.name,
    package: hand.package,
    version: FILEVORA_VERSION,
    needsAccount: hand.needsAccount,
    managedProvider: hand.managedProvider,
    billing: hand.billing,
    accounts: hand.accounts,
    hostedControlPlane: hand.hostedControlPlane,
    imports,
    cli: [...CLI_COMMANDS],
    runtimes: hand.runtimes,
    features: hand.features,
    productionUsage: hand.productionUsage,
    productionVerified: deriveProductionVerified(
      hand.productionUsage,
      hand.features,
    ),
    maintenance: hand.maintenance,
    notes: hand.notes,
    catalog: {
      schema: 'filevora.manifest/2',
      exports: exportsCatalog,
      endpoints: HTTP_ROUTES.map((route) => ({
        method: route.method,
        path: route.path,
        operation: route.operation,
        auth: route.auth,
        ...(route.experimental ? { experimental: true } : {}),
        request: route.request,
        response: route.response,
      })),
      config: flattenOptions(filesOptionsSchema, ''),
      env: envKeys.map((key) => {
        const info = zodType(envShape[key] as ZodTypeAny);
        const mapping = ENV_OPTION_MAP[key];
        return {
          key,
          option: mapping.option,
          type: info.type,
          ...(info.enum ? { enum: info.enum } : {}),
          default: mapping.default,
          ...(mapping.experimental ? { experimental: true } : {}),
        };
      }),
      errors: Object.entries(ERROR_CATALOG).map(([code, spec]) => ({
        code,
        httpStatus: spec.httpStatus,
        category: spec.category,
        retryable: spec.retryable,
        cause: spec.resolution.explanation,
        fix: spec.resolution.actions[0]?.description ?? spec.message,
      })),
      progress: PROGRESS_EVENT_FIELDS,
      telemetry: telemetryCatalog(),
      mcp: mcpCatalog(),
    },
  };
}
