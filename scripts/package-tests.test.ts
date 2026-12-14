import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { repoRoot } from './docker-services.ts';
import {
  DEFAULT_TEST_GLOB,
  LEGACY_FILE_BUDGET_MS,
  TEST_TIMEOUT_MS,
  nodeMajor,
  nodeTestArgs,
} from './package-tests-lib.ts';

test('Node >= 24 keeps the 60 s per-test default', () => {
  for (const major of [24, 26]) {
    assert.deepEqual(nodeTestArgs(major), [
      '--experimental-strip-types',
      '--test',
      '--test-force-exit',
      `--test-timeout=${TEST_TIMEOUT_MS}`,
      '--test-reporter=spec',
      DEFAULT_TEST_GLOB,
    ]);
  }
});

test('Node 22 and 23 get a per-file budget, since the timeout caps whole files there', () => {
  for (const major of [22, 23]) {
    assert.ok(
      nodeTestArgs(major).includes(`--test-timeout=${LEGACY_FILE_BUDGET_MS}`),
    );
  }
});

test('the per-file budget covers every per-test budget the package tests declare', () => {
  const testDir = path.join(repoRoot, 'packages/filevora/test');
  const declared = readdirSync(testDir)
    .filter((name) => name.endsWith('.test.ts'))
    .flatMap((name) => [
      ...readFileSync(path.join(testDir, name), 'utf8').matchAll(
        /const SLOW = \{ timeout: ([\d_]+) \}/g,
      ),
    ])
    .map((match) => Number((match[1] ?? '').replaceAll('_', '')));
  assert.ok(declared.length > 0);
  assert.ok(Math.max(...declared) <= LEGACY_FILE_BUDGET_MS);
});

test('positional arguments replace the default glob; flags are passed through', () => {
  const args = nodeTestArgs(24, [
    '--test-name-pattern=hls',
    'test/hls-jobs.test.ts',
  ]);
  assert.deepEqual(args.slice(-2), [
    '--test-name-pattern=hls',
    'test/hls-jobs.test.ts',
  ]);
  assert.equal(args.includes(DEFAULT_TEST_GLOB), false);
});

test('nodeMajor reads the major version', () => {
  assert.equal(nodeMajor('22.13.1'), 22);
  assert.equal(nodeMajor('26.13.1'), 26);
});

test('the package test script runs through the launcher', () => {
  const pkg = JSON.parse(
    readFileSync(path.join(repoRoot, 'packages/filevora/package.json'), 'utf8'),
  ) as { scripts: Record<string, string> };
  assert.match(pkg.scripts.test ?? '', /scripts\/package-tests\.ts/);
});
