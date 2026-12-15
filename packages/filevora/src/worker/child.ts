import { flushTelemetry } from '../telemetry/index.js';
import { runArchiveJobWithFiles } from './archive-runner.js';
import { runBulkJobWithFiles } from './bulk-runner.js';
import { retentionCleanupWithFiles } from './retention-cleanup.js';
import { runWorker } from './run.js';

const abort = new AbortController();
process.on('SIGTERM', () => abort.abort());
process.on('SIGINT', () => abort.abort());

// The embedded worker belongs to the process that spawned it. When that
// process dies without calling close() (a crash, SIGKILL, a test runner's
// forced exit), stop instead of living on as an orphan that keeps taking
// queue jobs. The IPC channel closes when the parent goes away; the ppid
// check covers a parent that spawned the child without one.
const parentPid = process.ppid;
const parentGone = () => {
  if (abort.signal.aborted) return;
  abort.abort();
  // Best effort: export buffered spans while the job winds down.
  void flushTelemetry(2000).catch(() => undefined);
  // Nobody waits for a graceful stop. An active job stalls and BullMQ hands
  // it to another worker, so do not let a stuck job keep this process alive.
  setTimeout(() => process.exit(1), 10_000).unref();
};
if (process.channel) {
  process.on('disconnect', parentGone);
  process.channel.unref();
}
const watchParent = setInterval(() => {
  if (process.ppid !== parentPid) parentGone();
}, 1_000);
watchParent.unref();

// A setup module (ADR 0037 D9) arrives through `node --import`, so it ran
// before this file's imports. Flush its providers before exiting (2 s cap).
try {
  await runWorker({
    signal: abort.signal,
    retentionCleanup: retentionCleanupWithFiles,
    runBulkJob: runBulkJobWithFiles,
    runArchiveJob: runArchiveJobWithFiles,
  });
} finally {
  await flushTelemetry(2000).catch(() => undefined);
}
process.exit(0);
