import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export type AppFramework = 'express' | 'fastify' | 'hono' | 'next' | 'node';
export type PackageManager = 'pnpm' | 'yarn' | 'npm';

export interface InitPlan {
  framework: AppFramework;
  packageManager: PackageManager;
  mode: 'stored';
  files: Array<{ path: string; contents: string }>;
  migration: string;
}

const HANDLER = {
  express: `import express from 'express';
import { createFiles } from 'filevora/server';
import { createFilesHandler, handleNodeRequest } from 'filevora/http';

const files = createFiles();
const handler = createFilesHandler({
  files,
  health: true,
  basePath: '/api/files',
  async authenticate(request) {
    const id = request.headers.get('x-user');
    const tenantId = request.headers.get('x-tenant');
    if (!id || !tenantId) return null;
    return { id, tenantId };
  },
  async authorize() {
    return true;
  },
  async policy() {
    return {};
  },
});

export const filevoraRouter = express.Router();
filevoraRouter.use((req, res) => {
  void handleNodeRequest(handler, req, res);
});
`,
  fastify: `import type { FastifyInstance } from 'fastify';
import { createFiles } from 'filevora/server';
import { createFilesHandler, handleNodeRequest } from 'filevora/http';

const files = createFiles();
const handler = createFilesHandler({
  files,
  health: true,
  basePath: '/api/files',
  async authenticate(request) {
    const id = request.headers.get('x-user');
    const tenantId = request.headers.get('x-tenant');
    if (!id || !tenantId) return null;
    return { id, tenantId };
  },
  async authorize() {
    return true;
  },
  async policy() {
    return {};
  },
});

export async function filevoraPlugin(app: FastifyInstance) {
  app.all('/*', async (request, reply) => {
    reply.hijack();
    await handleNodeRequest(handler, request.raw, reply.raw);
  });
}
`,
  hono: `import { Hono } from 'hono';
import { createFiles } from 'filevora/server';
import { createFilesHandler } from 'filevora/http';

const files = createFiles();
const handler = createFilesHandler({
  files,
  health: true,
  basePath: '/api/files',
  async authenticate(request) {
    const id = request.headers.get('x-user');
    const tenantId = request.headers.get('x-tenant');
    if (!id || !tenantId) return null;
    return { id, tenantId };
  },
  async authorize() {
    return true;
  },
  async policy() {
    return {};
  },
});

export const filevoraApp = new Hono();
filevoraApp.all('/*', (context) => handler(context.req.raw));
`,
  next: `import { createFiles } from 'filevora/server';
import { createFilesHandler } from 'filevora/http';

const files = createFiles();
const handler = createFilesHandler({
  files,
  health: true,
  basePath: '/api/files',
  async authenticate(request) {
    const id = request.headers.get('x-user');
    const tenantId = request.headers.get('x-tenant');
    if (!id || !tenantId) return null;
    return { id, tenantId };
  },
  async authorize() {
    return true;
  },
  async policy() {
    return {};
  },
});

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const DELETE = handler;
`,
  node: `import http from 'node:http';
import { createFiles } from 'filevora/server';
import { createFilesHandler, handleNodeRequest } from 'filevora/http';

const files = createFiles();
const handler = createFilesHandler({
  files,
  health: true,
  basePath: '/api/files',
  async authenticate(request) {
    const id = request.headers.get('x-user');
    const tenantId = request.headers.get('x-tenant');
    if (!id || !tenantId) return null;
    return { id, tenantId };
  },
  async authorize() {
    return true;
  },
  async policy() {
    return {};
  },
});

http.createServer((req, res) => {
  handleNodeRequest(handler, req, res).catch(() => {
    if (!res.headersSent) res.statusCode = 500;
    res.end();
  });
}).listen(8787);
`,
} as const;

const CLIENT = `import { createUploadClient } from 'filevora/client';

const client = createUploadClient({
  endpoint: '/api/files',
  headers: async () => ({ 'x-user': 'user', 'x-tenant': 'tenant' }),
});

export async function uploadFile(file: File) {
  const task = client.upload(file);
  return task.complete();
}
`;

export function detectFramework(dir: string): AppFramework {
  const pkg = readPackage(dir);
  const names = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
  ]);
  if (names.has('next')) return 'next';
  if (names.has('fastify')) return 'fastify';
  if (names.has('hono')) return 'hono';
  if (names.has('express')) return 'express';
  return 'node';
}

export function detectPackageManager(dir: string): PackageManager {
  const pkg = readPackage(dir);
  const declared = pkg.packageManager ?? '';
  if (declared.startsWith('pnpm')) return 'pnpm';
  if (declared.startsWith('yarn')) return 'yarn';
  if (declared.startsWith('npm')) return 'npm';
  if (existsSync(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(path.join(dir, 'yarn.lock'))) return 'yarn';
  if (existsSync(path.join(dir, 'package-lock.json'))) return 'npm';
  return 'npm';
}

export function planInit(input: {
  dir: string;
  framework?: AppFramework;
  databaseUrl?: string;
}): InitPlan {
  const framework = input.framework ?? detectFramework(input.dir);
  const packageManager = detectPackageManager(input.dir);
  const env = envTemplate(input.databaseUrl);
  const migration = `${packageManager === 'npm' ? 'npx' : packageManager} filevora migrate`;
  return {
    framework,
    packageManager,
    mode: 'stored',
    migration,
    files: [
      {
        path: path.join(input.dir, 'filevora', 'handler.ts'),
        contents: HANDLER[framework],
      },
      {
        path: path.join(input.dir, 'filevora', 'upload-snippet.ts'),
        contents: CLIENT,
      },
      {
        path: path.join(input.dir, '.env.filevora.example'),
        contents: env,
      },
    ],
  };
}

export function applyInit(
  plan: InitPlan,
  force: boolean,
): { written: string[]; skipped: string[] } {
  const existing = plan.files
    .map((file) => file.path)
    .filter((file) => existsSync(file));
  if (existing.length > 0 && !force) {
    const error = new Error(
      `Refusing to overwrite ${existing.join(', ')}. Pass --force to replace them.`,
    );
    error.name = 'INIT_EXISTS';
    throw error;
  }
  for (const file of plan.files) {
    mkdirSync(path.dirname(file.path), { recursive: true });
    writeFileSync(file.path, file.contents);
  }
  return { written: plan.files.map((file) => file.path), skipped: [] };
}

function envTemplate(databaseUrl?: string): string {
  const lines = [
    'FILEVORA_ENV=development',
    'FILEVORA_S3_ENDPOINT=http://127.0.0.1:9000',
    'FILEVORA_S3_REGION=us-east-1',
    'FILEVORA_S3_BUCKET=filevora',
    'FILEVORA_S3_ACCESS_KEY_ID=minio',
    'FILEVORA_S3_SECRET_ACCESS_KEY=minio-secret',
    'FILEVORA_S3_FORCE_PATH_STYLE=true',
    'REDIS_URL=redis://127.0.0.1:6379',
    `FILEVORA_DATABASE_URL=${databaseUrl ?? 'postgres://user:password@127.0.0.1:5432/app'}`,
    'FILEVORA_DEFAULT_PRESET=web-optimized',
    'FILEVORA_THUMBNAIL_WIDTH=480',
    '# Optional. Omit the key and descriptions stay off.',
    '# FILEVORA_GEMINI_API_KEY=',
    '# FILEVORA_DESCRIBE_FILES=false',
    'FILEVORA_DEFAULT_VISIBILITY=private',
    'FILEVORA_SIGNING_SECRET=replace-with-a-long-random-string',
    '# Trash: when true, DELETE soft-trashes instead of permanently deleting.',
    'FILEVORA_TRASH_ENABLED=false',
    '# Folders (1.10). Default off. Does not move existing files. See adr/0042-folders.md.',
    'FILEVORA_FOLDERS=false',
    '# FILEVORA_TRASH_RETENTION_DAYS=30',
    '# Content dedup (default off). See docs/dedup.md.',
    '# FILEVORA_DEDUP_MODE=off',
    '# FILEVORA_DEDUP_SCOPE=owner',
    '# FILEVORA_DEDUP_INSTANT_UPLOAD=false',
    '# FILEVORA_DEDUP_DISCLOSE=false',
    '# FILEVORA_DEDUP_REUSE_DESCRIPTIONS=true',
    '',
    '# Bulk + ZIP archives (default limits). See adr/0040-bulk-operations-and-zip-archives.md.',
    '# FILEVORA_BULK_MAX_SYNC_ITEMS=100',
    '# FILEVORA_BULK_MAX_ITEMS=10000',
    '# FILEVORA_BULK_CONCURRENCY=8',
    '# FILEVORA_ARCHIVE_MAX_FILES=1000',
    '# FILEVORA_ARCHIVE_MAX_BYTES=10737418240',
    '# FILEVORA_ARCHIVE_MAX_CONCURRENT=2',
    '# FILEVORA_ARCHIVE_URL_TTL_SECONDS=900',
    '# FILEVORA_ARCHIVE_PREPARED_TTL_HOURS=24',
    '# Placeholders (1.9). See adr/0041-image-video-placeholders.md.',
    '# FILEVORA_PLACEHOLDERS_ENABLED=true',
    '# FILEVORA_PLACEHOLDER_FORMATS=thumbhash',
    '# FILEVORA_PLACEHOLDER_DOMINANT_COLOR=true',
    '# FILEVORA_PLACEHOLDER_PALETTE=false',
    '# FILEVORA_PLACEHOLDER_PDF=existing',
    '# FILEVORA_PLACEHOLDER_INLINE_MAX_BYTES=5242880',
    '# Smart crop stays off until migrate has run and the host turns this on (ADR 0044).',
    'FILEVORA_SMART_CROP_ENABLED=false',
    '# FILEVORA_USAGE_CACHE_TTL_SECONDS=30',
    '# FILEVORA_TENANT_QUOTA_BYTES=',
    '# FILEVORA_JOB_HISTORY_DAYS=30',
    '# FILEVORA_JOB_FAILED_RETENTION_DAYS=7',
    '# FILEVORA_EVENTS_RETENTION_DAYS=7',
    '# FILEVORA_EVENTS_MAX_WAIT_SECONDS=30',
    '# HLS output (experimental)',
    '# FILEVORA_HLS_RENDITIONS=360,480,720,1080',
    '# FILEVORA_HLS_SEGMENT_SECONDS=6',
    '# FILEVORA_HLS_SEGMENT_DELIVERY=redirect',
    '# FILEVORA_HLS_URL_TTL_SECONDS=14400',
    '# FILEVORA_HLS_SEGMENT_URL_TTL_SECONDS=300',
    '# FILEVORA_HLS_BITRATES=',
    '# Observability (experimental): OpenTelemetry, needs @opentelemetry/api and your SDK setup',
    '# FILEVORA_OTEL_ENABLED=true',
    '# FILEVORA_OTEL_RECORD_IDS=true',
    '# FILEVORA_OTEL_RECORD_TENANT=false',
    '# FILEVORA_OTEL_METRIC_TENANT_ATTRIBUTE=false',
    '# FILEVORA_OTEL_SEGMENT_SPANS=false',
    '# FILEVORA_OTEL_PROPAGATE_WEBHOOKS=false',
    '# FILEVORA_TELEMETRY_SETUP=./otel-setup.mjs',
    '# MCP server (experimental): identity (stable), scopes, and limits of filevora mcp',
    '# FILEVORA_MCP_TENANT=your-tenant-id',
    '# FILEVORA_MCP_PRINCIPAL=mcp',
    '# FILEVORA_MCP_OWNER=owner-id',
    '# FILEVORA_MCP_SCOPES=read',
    '# FILEVORA_MCP_MAX_URL_TTL_SECONDS=900',
    '# FILEVORA_MCP_ALLOWED_ORIGINS=https://app.example.com',
    '# FILEVORA_MCP_RATE_LIMIT_PER_MINUTE=120',
    '# FILEVORA_MCP_LIMITS_ON_REDIS_ERROR=allow',
    '# FILEVORA_MCP_UPLOAD_ROOT=./mcp-uploads',
    '# FILEVORA_MCP_MAX_RESULTS=50',
    '# FILEVORA_MCP_MAX_CONCURRENT_OPERATIONS=2',
    '# FILEVORA_MCP_MAX_TEXT_BYTES=65536',
    '# FILEVORA_MCP_MAX_UPLOAD_BYTES=104857600',
  ];
  return `${lines.join('\n')}\n`;
}

function readPackage(dir: string): {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  packageManager?: string;
} {
  try {
    return JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      packageManager?: string;
    };
  } catch {
    return {};
  }
}
