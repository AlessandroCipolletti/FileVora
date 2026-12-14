/**
 * Arguments for `node --test` on the package tests (`pnpm --filter filevora test`).
 *
 * `--test-timeout` means different things across the Node versions we support:
 *
 * - Node >= 24 applies it to each test that does not set its own `timeout`.
 * - Node 22 and 23 also apply it to the wrapper test of every test file (each
 *   file runs in its own process). The whole file must then finish within the
 *   default, whatever `{ timeout }` its tests declare.
 *
 * The FFmpeg-heavy files (`hls-*.test.ts`, which run a dozen or more real HLS
 * ladder encodes) declare per-test budgets of 180-300 s and take about 100 s
 * as a whole on a 4 vCPU GitHub runner. With a 60 s default, Node 22 cancelled
 * them mid-file although no test hung. So on Node < 24 the default becomes a
 * per-file budget of the longest per-test budget in the suite; the per-test
 * 60 s guard is still enforced by every Node >= 24 run (CI's Node 24 job and
 * local development).
 */
export const TEST_TIMEOUT_MS = 60_000;
export const LEGACY_FILE_BUDGET_MS = 300_000;
export const DEFAULT_TEST_GLOB = 'test/**/*.test.ts';

/** First Node major whose `--test-timeout` no longer caps whole files. */
const PER_TEST_TIMEOUT_MAJOR = 24;

export function nodeMajor(version: string = process.versions.node): number {
  return Number.parseInt(version.split('.')[0] ?? '', 10);
}

export function testTimeoutFor(major: number): number {
  return major >= PER_TEST_TIMEOUT_MAJOR
    ? TEST_TIMEOUT_MS
    : LEGACY_FILE_BUDGET_MS;
}

/**
 * Extra arguments are passed through. Positional ones (test files or globs)
 * replace the default glob, so `pnpm --filter filevora test test/hls-jobs.test.ts`
 * runs one file with the same flags. Give flag values with `=`
 * (`--test-name-pattern=hls`).
 */
export function nodeTestArgs(major: number, extra: string[] = []): string[] {
  const files = extra.filter((arg) => !arg.startsWith('-'));
  const flags = extra.filter((arg) => arg.startsWith('-'));
  return [
    '--experimental-strip-types',
    '--test',
    '--test-force-exit',
    `--test-timeout=${testTimeoutFor(major)}`,
    '--test-reporter=spec',
    ...flags,
    ...(files.length > 0 ? files : [DEFAULT_TEST_GLOB]),
  ];
}
