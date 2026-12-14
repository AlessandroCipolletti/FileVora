/**
 * Runs the package tests with `node --test` (see `package-tests-lib.ts` for
 * why the timeout depends on the Node version). Run from `packages/filevora`.
 */
import { spawnSync } from 'node:child_process';
import { nodeMajor, nodeTestArgs } from './package-tests-lib.ts';

const result = spawnSync(
  process.execPath,
  nodeTestArgs(nodeMajor(), process.argv.slice(2)),
  { stdio: 'inherit' },
);
if (result.error) throw result.error;
if (result.signal) process.kill(process.pid, result.signal);
process.exit(result.status ?? 1);
