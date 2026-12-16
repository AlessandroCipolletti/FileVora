import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactConfig, resolveConfig } from '../config/load.js';
import type { FilesOptions } from '../config/schema.js';
import { runDoctor } from '../diagnostics/doctor.js';
import { isFileSdkError } from '../errors/error.js';
import type { HlsInfo } from '../types/index.js';
import { CLI_COMMANDS } from './commands.js';
import { FILEVORA_VERSION } from '../version.js';

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

function packageRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i += 1) {
    try {
      const pkg = JSON.parse(
        readFileSync(path.join(dir, 'package.json'), 'utf8'),
      ) as { name?: string };
      if (pkg.name === 'filevora') return dir;
    } catch {
      // keep walking
    }
    dir = path.dirname(dir);
  }
  throw new Error('Could not locate the filevora package root.');
}

function helpText(): string {
  return [
    'filevora — headless file upload SDK',
    '',
    'No Filevora account is required. Managed hosting is not part of this package.',
    '',
    'Usage:',
    ...CLI_COMMANDS.map((command) => `  filevora ${command}`),
    '',
    `version ${FILEVORA_VERSION}`,
  ].join('\n');
}

function printError(io: CliIo, json: boolean, error: unknown): void {
  if (isFileSdkError(error)) {
    const body = error.toJSON();
    if (json) io.stdout(`${JSON.stringify({ ok: false, error: body })}\n`);
    else io.stderr(`${body.code}: ${body.message}\n`);
    return;
  }
  const message = error instanceof Error ? error.message : 'Unknown CLI error';
  if (json)
    io.stdout(
      `${JSON.stringify({ ok: false, error: { code: 'INTERNAL', message } })}\n`,
    );
  else io.stderr(`${message}\n`);
}

/**
 * Run the Filevora CLI. Returns a process exit code and does not exit itself.
 */
export async function runCli(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  io?: CliIo,
): Promise<number> {
  const out = io ?? {
    stdout: (line) => process.stdout.write(line),
    stderr: (line) => process.stderr.write(line),
  };
  const json = argv.includes('--json');
  const args = argv.filter((arg) => arg !== '--json');
  const [command, sub] = args;

  try {
    if (!command || command === '--help' || command === '-h') {
      out.stdout(`${helpText()}\n`);
      return 0;
    }
    if (command === '--version' || command === '-v') {
      out.stdout(`${FILEVORA_VERSION}\n`);
      return 0;
    }
    if (command === 'capabilities') {
      const raw = readFileSync(
        path.join(packageRoot(), 'capabilities.json'),
        'utf8',
      );
      const manifest = JSON.parse(raw) as { version?: string };
      if (manifest.version !== FILEVORA_VERSION) {
        throw new Error(
          `capabilities.json version ${manifest.version} does not match ${FILEVORA_VERSION}`,
        );
      }
      out.stdout(json ? (raw.endsWith('\n') ? raw : `${raw}\n`) : `${raw}\n`);
      return 0;
    }
    if (command === 'manifest') {
      const { readManifest } = await import('../manifest/index.js');
      out.stdout(`${JSON.stringify(readManifest(), null, json ? 2 : 0)}\n`);
      return 0;
    }
    if (command === 'mcp') {
      const { runMcpCommand } = await import('../mcp/cli.js');
      return await runMcpCommand(args.slice(1), env, out, json);
    }
    if (command === 'config' && sub === 'validate') {
      const configPath = readOption(args, '--config');
      const fileOptions = configPath
        ? (JSON.parse(readFileSync(configPath, 'utf8')) as FilesOptions)
        : {};
      const config = resolveConfig(fileOptions, env);
      out.stdout(
        `${JSON.stringify({ ok: true, config: redactConfig(config) }, null, json ? 2 : 0)}\n`,
      );
      return 0;
    }
    if (command === 'init' && !readOption(args, '--profile')) {
      const { applyInit, planInit } = await import('./init-app.js');
      const dir = path.resolve(readOption(args, '--dir') ?? '.');
      const requested = readOption(args, '--framework');
      const framework =
        requested === 'express' ||
        requested === 'fastify' ||
        requested === 'hono' ||
        requested === 'next' ||
        requested === 'node'
          ? requested
          : undefined;
      const plan = planInit({
        dir,
        ...(framework ? { framework } : {}),
        ...(readOption(args, '--database-url')
          ? { databaseUrl: readOption(args, '--database-url') }
          : {}),
      });
      if (args.includes('--dry-run')) {
        out.stdout(
          `${JSON.stringify({ ok: true, dryRun: true, ...plan }, null, json ? 2 : 0)}\n`,
        );
        return 0;
      }
      try {
        const applied = applyInit(plan, args.includes('--force'));
        out.stdout(
          `${JSON.stringify({ ok: true, dryRun: false, ...plan, written: applied.written }, null, json ? 2 : 0)}\n`,
        );
        return 0;
      } catch (error) {
        if (error instanceof Error && error.name === 'INIT_EXISTS') {
          out.stderr(`${error.message}\n`);
          if (json) {
            out.stdout(
              `${JSON.stringify({ ok: false, code: 'INIT_EXISTS', message: error.message })}\n`,
            );
          }
          return 1;
        }
        throw error;
      }
    }
    if (command === 'init') {
      const profile = readOption(args, '--profile');
      const directory = readOption(args, '--dir') ?? '.';
      if (profile !== 'local-s3') {
        throw new Error(
          'Only --profile local-s3 is available. It writes a MinIO Compose file and does not start Docker.',
        );
      }
      const { mkdirSync, writeFileSync } = await import('node:fs');
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        path.join(directory, 'docker-compose.yml'),
        [
          '# Optional MinIO profile. The default test suite does not start Docker.',
          'services:',
          '  minio:',
          '    image: pgsty/silo:RELEASE.2026-11-12T00-00-00Z',
          '    command: server /data --console-address ":9001"',
          '    ports:',
          '      - "9000:9000"',
          '      - "9001:9001"',
          '    environment:',
          '      MINIO_ROOT_USER: local',
          '      MINIO_ROOT_PASSWORD: localpassword',
          '',
        ].join('\n'),
      );
      out.stdout(
        `${JSON.stringify({ ok: true, profile, directory, started: false })}\n`,
      );
      return 0;
    }
    if (command === 'cleanup') {
      const { createFiles } = await import('../server/index.js');
      const maxAge = Number(env.FILEVORA_RETENTION_MAX_AGE_DAYS || '');
      const unused = Number(env.FILEVORA_UNUSED_RETENTION_DAYS || '');
      const files = createFiles(
        {
          ...(env.FILEVORA_ENV === 'production' ||
          env.FILEVORA_ENV === 'development' ||
          env.FILEVORA_ENV === 'test'
            ? { env: env.FILEVORA_ENV }
            : { env: 'test' as const }),
          retention: {
            enabled: env.FILEVORA_RETENTION_ENABLED === 'true',
            ...(Number.isFinite(maxAge) && maxAge > 0
              ? { maxAgeDays: maxAge }
              : {}),
            ...(Number.isFinite(unused) && unused > 0
              ? { unusedAfterDays: unused }
              : {}),
          },
        },
        env,
      );
      try {
        const report = await files.retentionSweep(
          { dryRun: args.includes('--dry-run') },
          {
            principal: {
              id: 'cli',
              tenantId: readOption(args, '--tenant') ?? 'tenant',
            },
          },
        );
        out.stdout(`${JSON.stringify(report, null, json ? 2 : 0)}\n`);
      } finally {
        await files.close();
      }
      return 0;
    }
    if (command === 'trash' && sub === 'purge-expired') {
      const { createFiles } = await import('../server/index.js');
      const files = createFiles(
        {
          ...(env.FILEVORA_ENV === 'production' ||
          env.FILEVORA_ENV === 'development' ||
          env.FILEVORA_ENV === 'test'
            ? { env: env.FILEVORA_ENV }
            : { env: 'test' as const }),
        },
        env,
      );
      try {
        const report = await files.purgeExpiredTrash(
          { dryRun: args.includes('--dry-run') },
          {
            principal: {
              id: 'cli',
              tenantId: readOption(args, '--tenant') ?? 'tenant',
            },
          },
        );
        out.stdout(`${JSON.stringify(report, null, json ? 2 : 0)}\n`);
      } finally {
        await files.close();
      }
      return 0;
    }
    if (command === 'trash' && sub === 'stats') {
      const { createFiles } = await import('../server/index.js');
      const files = createFiles(
        {
          ...(env.FILEVORA_ENV === 'production' ||
          env.FILEVORA_ENV === 'development' ||
          env.FILEVORA_ENV === 'test'
            ? { env: env.FILEVORA_ENV }
            : { env: 'test' as const }),
        },
        env,
      );
      try {
        const tenant = readOption(args, '--tenant');
        const report = await files.trashStats(
          {
            principal: {
              id: 'cli',
              tenantId: tenant ?? 'tenant',
            },
          },
          { allTenants: !tenant },
        );
        out.stdout(`${JSON.stringify(report, null, json ? 2 : 0)}\n`);
      } finally {
        await files.close();
      }
      return 0;
    }
    if (command === 'trash') {
      out.stderr(
        'Unknown trash command. Use filevora trash purge-expired or filevora trash stats.\n',
      );
      return 2;
    }
    if (command === 'usage') {
      const { createFiles } = await import('../server/index.js');
      const files = createFiles(
        {
          ...(env.FILEVORA_ENV === 'production' ||
          env.FILEVORA_ENV === 'development' ||
          env.FILEVORA_ENV === 'test'
            ? { env: env.FILEVORA_ENV }
            : { env: 'test' as const }),
        },
        env,
      );
      try {
        const all = args.includes('--all');
        const tenant = readOption(args, '--tenant');
        const owner = readOption(args, '--owner');
        if (all) {
          // Stream one UsageReport per line (NDJSON) so large estates stay out of memory.
          let cursor: string | undefined;
          do {
            const page = await files.getUsageAll(
              {
                principal: { id: 'cli', tenantId: tenant ?? 'tenant' },
              },
              {
                limit: 50,
                ...(cursor ? { cursor } : {}),
                fresh: true,
              },
            );
            for (const report of page.items) {
              out.stdout(`${JSON.stringify(report)}\n`);
            }
            cursor = page.nextCursor ?? undefined;
          } while (cursor);
        } else {
          if (!tenant) {
            out.stderr('usage requires --tenant <id> or --all.\n');
            return 2;
          }
          const report = await files.getUsage(
            {
              principal: { id: 'cli', tenantId: tenant },
            },
            {
              ...(owner ? { ownerId: owner } : {}),
              fresh: true,
            },
          );
          out.stdout(`${JSON.stringify(report, null, json ? 2 : 0)}\n`);
        }
      } finally {
        await files.close();
      }
      return 0;
    }
    if (command === 'jobs') {
      const tenant = readOption(args, '--tenant');
      const allTenants = args.includes('--all-tenants');
      const { createFiles } = await import('../server/index.js');
      const files = createFiles(
        {
          ...(env.FILEVORA_ENV === 'production' ||
          env.FILEVORA_ENV === 'development' ||
          env.FILEVORA_ENV === 'test'
            ? { env: env.FILEVORA_ENV }
            : { env: 'test' as const }),
        },
        env,
      );
      try {
        if (sub === 'list') {
          if (!tenant) {
            out.stderr('jobs list requires --tenant <id>.\n');
            return 2;
          }
          const state = readOption(args, '--state');
          const type = readOption(args, '--type');
          const page = await files.listJobs(
            { principal: { id: 'cli', tenantId: tenant } },
            {
              ...(state ? { state: state as never } : {}),
              ...(type ? { type } : {}),
            },
          );
          out.stdout(`${JSON.stringify(page, null, json ? 2 : 0)}\n`);
          return 0;
        }
        if (sub === 'cancel') {
          const jobId = args[2];
          if (!tenant || !jobId) {
            out.stderr('jobs cancel requires <jobId> and --tenant <id>.\n');
            return 2;
          }
          const job = await files.cancelJob(jobId, {
            principal: { id: 'cli', tenantId: tenant },
          });
          out.stdout(`${JSON.stringify(job, null, json ? 2 : 0)}\n`);
          return 0;
        }
        if (sub === 'retry') {
          const jobId =
            args[2] && !args[2].startsWith('--') ? args[2] : undefined;
          if (jobId) {
            if (!tenant) {
              out.stderr('jobs retry <jobId> requires --tenant <id>.\n');
              return 2;
            }
            const job = await files.retryJob(jobId, {
              principal: { id: 'cli', tenantId: tenant },
            });
            out.stdout(`${JSON.stringify(job, null, json ? 2 : 0)}\n`);
            return 0;
          }
          if (!args.includes('--failed')) {
            out.stderr(
              'jobs retry requires <jobId> or --failed [--tenant | --all-tenants].\n',
            );
            return 2;
          }
          const type = readOption(args, '--type');
          const errorCode = readOption(args, '--error-code');
          const since = readOption(args, '--since');
          const dryRun = args.includes('--dry-run');
          const limitRaw = readOption(args, '--limit');
          const limit = limitRaw ? Number(limitRaw) : undefined;
          const filter = {
            ...(type ? { type } : {}),
            ...(errorCode ? { errorCode } : {}),
            ...(since ? { since } : {}),
          };
          if (allTenants) {
            // Operator-only: walk tenants via usage listing.
            const reports: unknown[] = [];
            let cursor: string | undefined;
            do {
              const page = await files.getUsageAll(
                { principal: { id: 'cli', tenantId: tenant ?? 'tenant' } },
                { limit: 50, ...(cursor ? { cursor } : {}), fresh: true },
              );
              for (const report of page.items) {
                const result = await files.retryJobs(
                  filter,
                  { principal: { id: 'cli', tenantId: report.tenantId } },
                  {
                    dryRun,
                    ...(limit !== undefined && Number.isFinite(limit)
                      ? { limit }
                      : {}),
                  },
                );
                reports.push({ tenantId: report.tenantId, ...result });
              }
              cursor = page.nextCursor ?? undefined;
            } while (cursor);
            out.stdout(`${JSON.stringify(reports, null, json ? 2 : 0)}\n`);
            return 0;
          }
          if (!tenant) {
            out.stderr(
              'jobs retry --failed requires --tenant <id> or --all-tenants.\n',
            );
            return 2;
          }
          const result = await files.retryJobs(
            filter,
            { principal: { id: 'cli', tenantId: tenant } },
            {
              dryRun,
              ...(limit !== undefined && Number.isFinite(limit)
                ? { limit }
                : {}),
            },
          );
          out.stdout(`${JSON.stringify(result, null, json ? 2 : 0)}\n`);
          return 0;
        }
        out.stderr('Unknown jobs command. Use list, retry, or cancel.\n');
        return 2;
      } finally {
        await files.close();
      }
    }
    if (command === 'reprocess') {
      const fileId = sub && !sub.startsWith('--') ? sub : undefined;
      const tenant = readOption(args, '--tenant');
      if (!fileId || !tenant || tenant.startsWith('--')) {
        out.stderr('reprocess requires <fileId> and --tenant <id>.\n');
        return 2;
      }
      // --only-failed is the default and stays accepted; --all-versions turns it off.
      if (args.includes('--only-failed') && args.includes('--all-versions')) {
        out.stderr(
          'reprocess takes --only-failed or --all-versions, not both.\n',
        );
        return 2;
      }
      const preset = readOption(args, '--preset');
      if (args.includes('--preset') && (!preset || preset.startsWith('--'))) {
        out.stderr('reprocess --preset requires a preset name.\n');
        return 2;
      }
      const { createFiles } = await import('../server/index.js');
      const files = createFiles(
        {
          ...(env.FILEVORA_ENV === 'production' ||
          env.FILEVORA_ENV === 'development' ||
          env.FILEVORA_ENV === 'test'
            ? { env: env.FILEVORA_ENV }
            : { env: 'test' as const }),
        },
        env,
      );
      try {
        const job = await files.reprocessFile(
          fileId,
          {
            onlyFailed: !args.includes('--all-versions'),
            describe: args.includes('--describe'),
            ...(preset ? { preset } : {}),
          },
          { principal: { id: 'cli', tenantId: tenant } },
        );
        out.stdout(`${JSON.stringify(job, null, json ? 2 : 0)}\n`);
      } finally {
        await files.close();
      }
      return 0;
    }
    if (command === 'hls') {
      if (sub !== 'inspect') {
        out.stderr('Unknown hls command. Use inspect.\n');
        return 2;
      }
      const fileId = args[2] && !args[2].startsWith('--') ? args[2] : undefined;
      const tenant = readOption(args, '--tenant');
      if (!fileId || !tenant || tenant.startsWith('--')) {
        out.stderr('hls inspect requires <fileId> and --tenant <id>.\n');
        return 2;
      }
      const { createFiles } = await import('../server/index.js');
      const files = createFiles(
        {
          ...(env.FILEVORA_ENV === 'production' ||
          env.FILEVORA_ENV === 'development' ||
          env.FILEVORA_ENV === 'test'
            ? { env: env.FILEVORA_ENV }
            : { env: 'test' as const }),
        },
        env,
      );
      try {
        const info = await files.getHlsInfo(fileId, {
          principal: { id: 'cli', tenantId: tenant },
        });
        out.stdout(
          json ? `${JSON.stringify(info, null, 2)}\n` : hlsInfoText(info),
        );
      } finally {
        await files.close();
      }
      return 0;
    }
    if (command === 'events') {
      const tenant = readOption(args, '--tenant');
      if (!tenant) {
        out.stderr('events requires --tenant <id>.\n');
        return 2;
      }
      const { createFiles } = await import('../server/index.js');
      const files = createFiles(
        {
          ...(env.FILEVORA_ENV === 'production' ||
          env.FILEVORA_ENV === 'development' ||
          env.FILEVORA_ENV === 'test'
            ? { env: env.FILEVORA_ENV }
            : { env: 'test' as const }),
        },
        env,
      );
      try {
        if (sub === 'tail') {
          const after = readOption(args, '--after');
          const typesRaw = readOption(args, '--types');
          const types = typesRaw
            ? typesRaw
                .split(',')
                .map((t) => t.trim())
                .filter(Boolean)
            : undefined;
          let cursor = after;
          for (;;) {
            const page = await files.listEvents(
              { principal: { id: 'cli', tenantId: tenant } },
              {
                ...(cursor ? { after: cursor } : {}),
                ...(types ? { types } : {}),
                waitMs: 25_000,
                limit: 50,
              },
            );
            for (const event of page.events) {
              out.stdout(`${JSON.stringify(event)}\n`);
            }
            if (page.nextCursor) cursor = page.nextCursor;
            if (!process.stdout.writable) break;
          }
          return 0;
        }
        if (sub === 'replay') {
          const to = readOption(args, '--to');
          const after = readOption(args, '--after');
          if (!to || !after) {
            out.stderr(
              'events replay requires --to <webhookUrl> and --after <cursor>.\n',
            );
            return 2;
          }
          const secret = readOption(args, '--secret');
          let cursor: string | undefined = after;
          let replayed = 0;
          while (cursor) {
            const page = await files.replayEvents(
              { principal: { id: 'cli', tenantId: tenant } },
              {
                to,
                after: cursor,
                ...(secret ? { secret } : {}),
                limit: 50,
              },
            );
            replayed += page.replayed;
            cursor = page.nextCursor ?? undefined;
            if (page.replayed === 0 && !page.nextCursor) break;
          }
          out.stdout(
            `${JSON.stringify({ ok: true, replayed }, null, json ? 2 : 0)}\n`,
          );
          return 0;
        }
        out.stderr('Unknown events command. Use tail or replay.\n');
        return 2;
      } finally {
        await files.close();
      }
    }
    if (command === 'bulk') {
      const tenant = readOption(args, '--tenant');
      const idsRaw = readOption(args, '--ids');
      if (!sub || !tenant || !idsRaw) {
        out.stderr(
          'bulk requires <operation>, --tenant <id>, and --ids <id,id,...>.\n',
        );
        return 2;
      }
      const operation = bulkCliOperation(sub);
      if (!operation) {
        out.stderr(
          'Unknown bulk operation. Use trash, restore, purge, tags, attrs, visibility, favorite, library-hidden, or reprocess.\n',
        );
        return 2;
      }
      const fileIds = idsRaw
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
      if (fileIds.length === 0) {
        out.stderr('bulk --ids must list at least one file id.\n');
        return 2;
      }
      const { createFiles } = await import('../server/index.js');
      const files = createFiles(
        {
          ...(env.FILEVORA_ENV === 'production' ||
          env.FILEVORA_ENV === 'development' ||
          env.FILEVORA_ENV === 'test'
            ? { env: env.FILEVORA_ENV }
            : { env: 'test' as const }),
        },
        env,
      );
      try {
        if (operation === 'purge') {
          const confirm = readOption(args, '--confirm');
          if (confirm !== 'permanently-delete') {
            out.stderr('bulk purge requires --confirm permanently-delete.\n');
            return 2;
          }
        }
        const result = await files.bulk(
          {
            operation,
            fileIds,
            mode: 'auto',
            ...(operation === 'purge'
              ? { confirm: 'permanently-delete' as const }
              : {}),
          },
          { principal: { id: 'cli', tenantId: tenant } },
        );
        out.stdout(`${JSON.stringify(result, null, json ? 2 : 0)}\n`);
      } finally {
        await files.close();
      }
      return 0;
    }
    if (command === 'archive') {
      const tenant = readOption(args, '--tenant');
      const { createFiles } = await import('../server/index.js');
      const files = createFiles(
        {
          ...(env.FILEVORA_ENV === 'production' ||
          env.FILEVORA_ENV === 'development' ||
          env.FILEVORA_ENV === 'test'
            ? { env: env.FILEVORA_ENV }
            : { env: 'test' as const }),
        },
        env,
      );
      try {
        if (sub === 'create') {
          const idsRaw = readOption(args, '--ids');
          if (!tenant || !idsRaw) {
            out.stderr(
              'archive create requires --tenant <id> and --ids <id,id,...>.\n',
            );
            return 2;
          }
          const fileIds = idsRaw
            .split(',')
            .map((id) => id.trim())
            .filter(Boolean);
          const filename = readOption(args, '--filename');
          const prepare = args.includes('--prepare');
          const grant = await files.createArchive(
            {
              fileIds,
              ...(filename ? { filename } : {}),
              ...(prepare ? { mode: 'prepared' as const } : {}),
            },
            { principal: { id: 'cli', tenantId: tenant } },
          );
          out.stdout(`${JSON.stringify(grant, null, json ? 2 : 0)}\n`);
          return 0;
        }
        if (sub === 'status') {
          const archiveId =
            args[2] && !args[2].startsWith('--') ? args[2] : undefined;
          if (!tenant || !archiveId) {
            out.stderr(
              'archive status requires <archiveId> and --tenant <id>.\n',
            );
            return 2;
          }
          const report = await files.getArchive(archiveId, {
            principal: { id: 'cli', tenantId: tenant },
          });
          out.stdout(`${JSON.stringify(report, null, json ? 2 : 0)}\n`);
          return 0;
        }
        out.stderr('Unknown archive command. Use create or status.\n');
        return 2;
      } finally {
        await files.close();
      }
    }
    if (command === 'migrate') {
      const { migrateHost } = await import('../metadata/migrate-host.js');
      const config = resolveConfig({}, env);
      await migrateHost(config);
      out.stdout(
        `${JSON.stringify({ ok: true, driver: config.database.driver })}\n`,
      );
      return 0;
    }
    if (command === 'dedup') {
      const tenant = readOption(args, '--tenant');
      const config = resolveConfig({}, env);
      if (sub === 'scan') {
        const { runDedupScan } = await import('./dedup-backfill.js');
        const report = await runDedupScan(config, {
          ...(tenant ? { tenantId: tenant } : {}),
        });
        out.stdout(`${JSON.stringify(report, null, json ? 2 : 0)}\n`);
        return 0;
      }
      if (sub === 'backfill') {
        const { runDedupBackfill } = await import('./dedup-backfill.js');
        const report = await runDedupBackfill(config, {
          ...(tenant ? { tenantId: tenant } : {}),
          dryRun: args.includes('--dry-run'),
          collapse: args.includes('--collapse'),
          onSummary: (line) => out.stdout(`${line}\n`),
        });
        out.stdout(`${JSON.stringify(report, null, json ? 2 : 0)}\n`);
        return 0;
      }
      out.stderr(
        'Unknown dedup command. Use filevora dedup scan or backfill.\n',
      );
      return 2;
    }
    if (command === 'placeholders') {
      const tenant = readOption(args, '--tenant');
      const kind = readOption(args, '--kind');
      const limitRaw = readOption(args, '--limit');
      const limit =
        limitRaw && !limitRaw.startsWith('--')
          ? Number.parseInt(limitRaw, 10)
          : undefined;
      const config = resolveConfig({}, env);
      if (sub === 'backfill') {
        const { runPlaceholdersBackfill } =
          await import('./placeholders-backfill.js');
        const report = await runPlaceholdersBackfill(config, {
          ...(tenant ? { tenantId: tenant } : {}),
          ...(kind ? { kinds: kind } : {}),
          dryRun: args.includes('--dry-run'),
          ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
          onProgress: (line) => out.stdout(`${line}\n`),
        });
        out.stdout(`${JSON.stringify(report, null, json ? 2 : 0)}\n`);
        return 0;
      }
      out.stderr(
        'Unknown placeholders command. Use filevora placeholders backfill.\n',
      );
      return 2;
    }
    if (command === 'smart-crop') {
      const tenant = readOption(args, '--tenant');
      const limitRaw = readOption(args, '--limit');
      const limit =
        limitRaw && !limitRaw.startsWith('--')
          ? Number.parseInt(limitRaw, 10)
          : undefined;
      const config = resolveConfig({}, env);
      if (sub === 'backfill') {
        const { runSmartCropBackfill } =
          await import('./smart-crop-backfill.js');
        const report = await runSmartCropBackfill(config, {
          ...(tenant ? { tenantId: tenant } : {}),
          dryRun: args.includes('--dry-run'),
          ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
          onProgress: (line) => out.stdout(`${line}\n`),
        });
        out.stdout(`${JSON.stringify(report, null, json ? 2 : 0)}\n`);
        return 0;
      }
      out.stderr(
        'Unknown smart-crop command. Use filevora smart-crop backfill.\n',
      );
      return 2;
    }
    if (command === 'doctor') {
      const deep = args.includes('--deep');
      const report = await runDoctor({}, env, { deep });
      out.stdout(`${JSON.stringify(report, null, json ? 2 : 0)}\n`);
      return report.ok ? 0 : 1;
    }
    if (command === 'worker') {
      if (sub === '--help' || args.includes('--help')) {
        out.stdout(
          [
            'filevora worker [--once] [--max-jobs=N] [--max-idle-ms=M] [--config=path] [--telemetry-setup=module]',
            'Poll the processing queue in this process. Does not spawn another worker.',
            '  --once          drain one ready job, then exit',
            '  --max-jobs      exit after N jobs',
            '  --max-idle-ms   exit after M ms with an empty queue',
            '  --config        load JSON options written for an embedded worker',
            '  --telemetry-setup  import an OpenTelemetry setup module first (experimental)',
            'Redis and BullMQ are required. Run this beside the host process.',
            '',
          ].join('\n'),
        );
        return 0;
      }
      const runOptions = workerRunFromArgs(args, env);
      const { runWorker } = await import('../worker/run.js');
      const { retentionCleanupWithFiles } =
        await import('../worker/retention-cleanup.js');
      // SIGTERM/SIGINT stop the worker gracefully (the active job finishes,
      // telemetry is flushed), like the embedded child. A second signal
      // exits at once.
      const stop = new AbortController();
      const onSignal = (signal: NodeJS.Signals) => {
        if (stop.signal.aborted) process.exit(signal === 'SIGINT' ? 130 : 143);
        stop.abort();
      };
      process.on('SIGTERM', onSignal);
      process.on('SIGINT', onSignal);
      try {
        await runWorker({
          ...runOptions,
          signal: stop.signal,
          retentionCleanup: retentionCleanupWithFiles,
        });
      } finally {
        process.off('SIGTERM', onSignal);
        process.off('SIGINT', onSignal);
        // runWorker leaves the cached queue connection open for in-process
        // callers; this process is done with it, and it would keep the
        // event loop alive after a bounded run.
        const { closeAllProcessingQueues } =
          await import('../queue/processing-queue.js');
        await closeAllProcessingQueues();
        await flushWorkerTelemetry();
      }
      return 0;
    }
    out.stderr(`Unknown command. Run filevora --help.\n`);
    return 2;
  } catch (error) {
    printError(out, json || command === 'config', error);
    return 1;
  }
}

/** Human summary of `files.getHlsInfo`. No URLs, no storage keys. */
function hlsInfoText(info: HlsInfo): string {
  const duration =
    info.durationMs === null
      ? 'unknown'
      : `${(info.durationMs / 1000).toFixed(1)}s`;
  return [
    `file          ${info.fileId}`,
    `package       ${info.packageId}`,
    `segments      ${info.segmentCount} x ${info.segmentSeconds}s ${info.segmentFormat}`,
    `audio         ${info.audio}`,
    `bytes         ${info.bytes}`,
    `duration      ${duration}`,
    `created       ${info.createdAt}`,
    'renditions',
    ...info.renditions.map((rendition) =>
      `  ${rendition.name.padEnd(6)} ${`${rendition.width}x${rendition.height}`.padEnd(10)} ${String(rendition.bitrate).padStart(9)} bps  ${rendition.codecs ?? ''}`.trimEnd(),
    ),
    '',
  ].join('\n');
}

/**
 * Best effort, bounded at 2 s: export what the host's providers still buffer
 * before the worker exits. Telemetry never changes the worker's exit code.
 * Imported lazily so the CLI's static graph stays unchanged.
 */
async function flushWorkerTelemetry(): Promise<void> {
  try {
    const { flushTelemetry } = await import('../telemetry/index.js');
    await flushTelemetry(2000);
  } catch {
    // ignore
  }
}

function workerRunFromArgs(
  args: string[],
  env: NodeJS.ProcessEnv,
): {
  once?: boolean;
  limit?: number;
  maxIdleMs?: number;
} {
  const once = args.includes('--once');
  const jobs = flagValue(args, '--max-jobs');
  const idle = flagValue(args, '--max-idle-ms');
  const configPath = flagValue(args, '--config');
  if (jobs !== undefined && (!/^\d+$/.test(jobs) || Number(jobs) < 1)) {
    throw new Error('--max-jobs must be a positive integer.');
  }
  if (idle !== undefined && (!/^\d+$/.test(idle) || Number(idle) < 1)) {
    throw new Error('--max-idle-ms must be a positive integer.');
  }
  if (configPath) env.FILEVORA_CONFIG_PATH = configPath;
  return {
    ...(once ? { once: true } : {}),
    ...(jobs !== undefined ? { limit: Number(jobs) } : {}),
    ...(idle !== undefined ? { maxIdleMs: Number(idle) } : {}),
  };
}

function bulkCliOperation(
  name: string,
):
  | 'trash'
  | 'restore'
  | 'purge'
  | 'tags'
  | 'attrs'
  | 'visibility'
  | 'favorite'
  | 'libraryHidden'
  | 'reprocess'
  | null {
  switch (name) {
    case 'trash':
    case 'restore':
    case 'purge':
    case 'tags':
    case 'attrs':
    case 'visibility':
    case 'favorite':
    case 'reprocess':
      return name;
    case 'library-hidden':
      return 'libraryHidden';
    default:
      return null;
  }
}

function flagValue(args: string[], flag: string): string | undefined {
  const prefixed = `${flag}=`;
  const inline = args.find((arg) => arg.startsWith(prefixed));
  if (inline) return inline.slice(prefixed.length);
  return readOption(args, flag);
}

function readOption(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  return args[index + 1];
}
