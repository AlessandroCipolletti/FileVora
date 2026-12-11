// Feature set: stored. Postgres metadata, a Redis queue, S3 bytes, and a separate worker loop.
// The app enqueues jobs and never spawns a worker (`processing.mode: "distributed"`). In
// production, run `npx filevora worker` in its own process. This recipe runs the same worker
// loop in this process, so one command proves the whole path.
import { createFiles } from 'filevora/server';
import { runWorker } from 'filevora/worker';
import { optionsFromEnv } from '../shared/env.ts';
import { directSmoke } from '../shared/direct.ts';

const options = optionsFromEnv({
  provider: 'distributed',
  processing: { mode: 'distributed', spawn: 'never' },
});
const files = createFiles(options);
const stopWorker = new AbortController();
const worker = runWorker({ options, signal: stopWorker.signal });

try {
  await directSmoke(files, { id: 'user-pg', tenantId: 'tenant-pg' });
  process.stdout.write(
    `${JSON.stringify({ ok: true, recipe: 'distributed-postgres' })}\n`,
  );
} finally {
  stopWorker.abort();
  await worker.catch(() => undefined);
  await files.close();
}
