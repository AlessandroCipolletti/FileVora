import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RECIPE_TIMEOUT_MS,
  describeRecipeFailure,
  recipesRedisProblem,
} from './recipes-lib.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

interface Recipe {
  id: string;
  /** Entry file, relative to the repo root. */
  entry: string;
  args: string[];
  /** Returns a reason to skip, or undefined when the recipe can run. */
  preflight?: () => string | undefined;
}

const postgresReady = (): string | undefined => {
  const databaseUrl =
    process.env.FILEVORA_DATABASE_URL ?? process.env.FILEVORA_POSTGRES_URL;
  const endpoint = process.env.FILEVORA_S3_ENDPOINT;
  const bucket = process.env.FILEVORA_S3_BUCKET;
  const accessKeyId = process.env.FILEVORA_S3_ACCESS_KEY_ID;
  const secretAccessKey = process.env.FILEVORA_S3_SECRET_ACCESS_KEY;
  const missing = [
    ['FILEVORA_DATABASE_URL', databaseUrl],
    ['REDIS_URL', process.env.REDIS_URL],
    ['FILEVORA_S3_ENDPOINT', endpoint],
    ['FILEVORA_S3_BUCKET', bucket],
    ['FILEVORA_S3_ACCESS_KEY_ID', accessKeyId],
    ['FILEVORA_S3_SECRET_ACCESS_KEY', secretAccessKey],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) return `set ${missing.join(', ')}`;
  if (!/^postgres(ql)?:\/\//.test(databaseUrl ?? '')) {
    return 'FILEVORA_DATABASE_URL must be a postgres:// URL';
  }
  return undefined;
};

/** Each recipe runs in its own process so one failure cannot leak state into the next. */
const RECIPES: Recipe[] = [
  { id: 'fixture-app', entry: 'examples/fixture-app/src/run.ts', args: [] },
  {
    id: 'node-minimal',
    entry: 'examples/node-minimal/server.ts',
    args: ['--check'],
  },
  {
    id: 'express-minimal',
    entry: 'examples/express-minimal/server.ts',
    args: ['--check'],
  },
  {
    id: 'nestjs-minimal',
    entry: 'examples/nestjs-minimal/main.ts',
    args: ['--check'],
  },
  {
    id: 'nextjs-minimal',
    entry: 'examples/nextjs-minimal/server.ts',
    args: ['--check'],
  },
  { id: 's3-compatible', entry: 'examples/s3-compatible/run.ts', args: [] },
  { id: 'mcp-stdio', entry: 'examples/mcp-stdio/run.ts', args: [] },
  {
    id: 'distributed-postgres',
    entry: 'examples/distributed-postgres/run.ts',
    args: [],
    preflight: postgresReady,
  },
  {
    id: 'bulk-archive-e2e',
    entry: 'docs/recipes/bulk-archive-e2e/run.ts',
    args: [],
  },
  {
    id: 'placeholders-e2e',
    entry: 'docs/recipes/placeholders-e2e/run.ts',
    args: [],
  },
  {
    id: 'smart-crop-e2e',
    entry: 'docs/recipes/smart-crop-e2e/run.ts',
    args: [],
  },
];

interface SuccessLine {
  ok: boolean;
  recipe: string;
}

/** The last stdout line that parses as JSON with `ok` and `recipe`. */
function successLine(stdout: string): SuccessLine | undefined {
  const lines = stdout.trim().split('\n').reverse();
  for (const line of lines) {
    try {
      const value = JSON.parse(line) as Partial<SuccessLine>;
      if (typeof value.ok === 'boolean' && typeof value.recipe === 'string') {
        return value as SuccessLine;
      }
    } catch {
      // Not the success line. Keep looking.
    }
  }
  return undefined;
}

/** The integration manifest must list exactly these recipes, each pointing at a real directory. */
function checkIntegrationManifest(): void {
  const manifest = JSON.parse(
    readFileSync(path.join(root, 'filevora.integration.json'), 'utf8'),
  ) as {
    schema_version?: string;
    package?: string;
    package_version?: string;
    needs_account?: boolean;
    required_services?: string[];
    recipes?: Array<{ id: string; path: string; status: string }>;
    validation?: { command?: string };
  };
  const pkg = JSON.parse(
    readFileSync(path.join(root, 'packages/filevora/package.json'), 'utf8'),
  ) as { version?: string };
  if (manifest.package !== 'filevora')
    throw new Error('manifest package must be filevora');
  if (manifest.package_version !== pkg.version) {
    throw new Error(
      `manifest package_version (${manifest.package_version}) must match packages/filevora/package.json (${pkg.version})`,
    );
  }
  if (manifest.needs_account !== false)
    throw new Error('manifest must say needs_account: false');
  if (!manifest.schema_version)
    throw new Error('manifest is missing schema_version');
  if (manifest.validation?.command !== 'pnpm run recipes') {
    throw new Error('manifest validation.command must be "pnpm run recipes"');
  }
  const listed = (manifest.recipes ?? []).map((recipe) => recipe.id).sort();
  const expected = RECIPES.map((recipe) => recipe.id).sort();
  if (JSON.stringify(listed) !== JSON.stringify(expected)) {
    throw new Error(
      `manifest recipes ${listed.join(',')} do not match ${expected.join(',')}`,
    );
  }
  for (const recipe of manifest.recipes ?? []) {
    if (recipe.status !== 'supported')
      throw new Error(`recipe ${recipe.id} is not supported`);
    const dir = path.join(root, recipe.path);
    if (!existsSync(dir))
      throw new Error(`recipe ${recipe.id} path ${recipe.path} is missing`);
  }
}

/** Every example README must describe a runnable example, not a placeholder. */
function checkExampleReadmes(): void {
  const examplesDir = path.join(root, 'examples');
  for (const name of readdirSync(examplesDir)) {
    const readme = path.join(examplesDir, name, 'README.md');
    if (!existsSync(readme)) continue;
    if (/not executable yet/i.test(readFileSync(readme, 'utf8'))) {
      throw new Error(
        `examples/${name}/README.md still says it is not executable`,
      );
    }
  }
}

/** Runs every recipe. Returns the process exit code. */
function runRecipes(): number {
  checkIntegrationManifest();
  checkExampleReadmes();

  const requireServices = process.env.RECIPES_REQUIRE_SERVICES === '1';
  const ran: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];

  for (const recipe of RECIPES) {
    const reason = recipe.preflight?.();
    if (reason) {
      if (requireServices)
        throw new Error(`recipe ${recipe.id} cannot run: ${reason}`);
      skipped.push({ id: recipe.id, reason });
      process.stdout.write(`skip ${recipe.id}: ${reason}\n`);
      continue;
    }
    const run = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--disable-warning=ExperimentalWarning',
        path.join(root, recipe.entry),
        ...recipe.args,
      ],
      { cwd: root, encoding: 'utf8', timeout: RECIPE_TIMEOUT_MS },
    );
    const line = successLine(run.stdout);
    if (run.status !== 0 || line?.ok !== true || line.recipe !== recipe.id) {
      process.stderr.write(`${run.stdout}${run.stderr}\n`);
      process.stderr.write(
        `\n${describeRecipeFailure(recipe.id, {
          status: run.status,
          signal: run.signal,
          error: run.error,
          stderr: run.stderr,
        })}\n`,
      );
      return 1;
    }
    ran.push(recipe.id);
    process.stdout.write(`${JSON.stringify(line)}\n`);
  }

  process.stdout.write(
    `${JSON.stringify({ ok: true, ran: ran.length, skipped: skipped.map((item) => item.id) })}\n`,
  );
  return 0;
}

// The examples connect to Redis, so fail before the first recipe when it is missing or unreachable.
const redisProblem = await recipesRedisProblem(process.env);
if (redisProblem) {
  process.stderr.write(`\nrecipes preflight: ${redisProblem}\n`);
  process.exitCode = 1;
} else {
  process.exitCode = runRecipes();
}
