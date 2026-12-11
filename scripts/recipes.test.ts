import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  RECIPE_TIMEOUT_MS,
  describeRecipeFailure,
  recipesRedisProblem,
} from './recipes-lib.ts';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

test('recipesRedisProblem names the recipes and points at services and test:docker when REDIS_URL is unset', async () => {
  const problem = await recipesRedisProblem({});
  assert.match(
    problem ?? '',
    /The recipes need Redis, but REDIS_URL is not set/,
  );
  assert.match(problem ?? '', /pnpm services:up/);
  assert.match(problem ?? '', /pnpm test:docker/);
  assert.match(
    problem ?? '',
    /REDIS_URL=redis:\/\/127\.0\.0\.1:16379 pnpm run recipes/,
  );
});

test('recipesRedisProblem reports an unreachable Redis from REDIS_URL', async () => {
  const problem = await recipesRedisProblem(
    { REDIS_URL: 'redis://127.0.0.1:1' },
    500,
  );
  assert.match(
    problem ?? '',
    /The recipes need Redis, but nothing answered at 127\.0\.0\.1:1/,
  );
});

test('recipesRedisProblem accepts a reachable Redis', async () => {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const problem = await recipesRedisProblem({
      REDIS_URL: `redis://127.0.0.1:${address.port}`,
    });
    assert.equal(problem, undefined);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('describeRecipeFailure names the exit code and the last stderr lines', () => {
  const stderr = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join(
    '\n',
  );
  const message = describeRecipeFailure('node-minimal', {
    status: 1,
    signal: null,
    stderr,
  });
  assert.match(message, /^recipe node-minimal failed: exit code 1/);
  assert.match(message, /last stderr lines:/);
  assert.match(message, / {2}line 20$/);
  assert.doesNotMatch(message, /line 1$/m);
});

test('describeRecipeFailure names a killed signal and a timeout', () => {
  assert.match(
    describeRecipeFailure('fixture-app', {
      status: null,
      signal: 'SIGTERM',
      stderr: '',
    }),
    /killed by signal SIGTERM/,
  );
  const timeout = Object.assign(new Error('spawnSync node ETIMEDOUT'), {
    code: 'ETIMEDOUT',
  });
  const message = describeRecipeFailure('s3-compatible', {
    status: null,
    signal: 'SIGTERM',
    error: timeout,
    stderr: '',
  });
  assert.equal(
    message,
    `recipe s3-compatible failed: timed out after ${RECIPE_TIMEOUT_MS / 1000} seconds`,
  );
});

test('describeRecipeFailure flags exit 0 without a matching success line', () => {
  const message = describeRecipeFailure('fixture-app', {
    status: 0,
    signal: null,
    stderr: '',
  });
  assert.match(message, /exit code 0, but the success line did not match/);
});

test('pnpm run recipes exits before the first recipe when REDIS_URL is unset', () => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.REDIS_URL;
  delete env.FILES_REDIS_URL;
  const run = spawnSync(
    process.execPath,
    [
      '--experimental-strip-types',
      '--disable-warning=ExperimentalWarning',
      path.join(repoRoot, 'scripts/recipes.ts'),
    ],
    { cwd: repoRoot, env, encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(run.status, 1);
  assert.match(
    run.stderr,
    /recipes preflight: The recipes need Redis, but REDIS_URL is not set/,
  );
  assert.doesNotMatch(run.stdout, /"recipe":/);
  assert.doesNotMatch(run.stdout, /"ran":/);
});
