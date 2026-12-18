import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactConfig, resolveConfig } from '../config/load.js';
import type { FilesOptions } from '../config/schema.js';
import { isFileSdkError } from '../errors/error.js';
import { FILEVORA_VERSION } from '../version.js';
import { CLI_COMMANDS, readOption, runLaterCliCommands } from './commands.js';
import type { CliIo } from './io.js';

export type { CliIo };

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
    return await runLaterCliCommands(command, sub, args, env, out, json);
  } catch (error) {
    printError(out, json || command === 'config', error);
    return 1;
  }
}
