import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runWorker } from '../dist/worker/index.js';
import { workerConfigOptions } from '../dist/worker/supervisor.js';
import { startLocalStack } from './local-stack.ts';
import { uploadPng } from './trash-helpers.ts';

const principal = { id: 'user-a', tenantId: 'tenant-a' };

test('job queued when file is trashed does not publish variants; restore reaches ready', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-trash-jobs-'));
  const stack = await startLocalStack(dir, {
    upload: { chunkBytes: 64 * 1024 },
    processing: { mode: 'worker', spawn: 'never' },
    defaults: { allowedMimeTypes: ['image/png'] },
  });
  const files = stack.files;
  const options = workerConfigOptions(files.config);
  try {
    const record = await uploadPng(files, principal);
    const job = await files.process(record.id, {}, { principal });
    assert.equal(job.state === 'queued' || job.state === 'processing', true);

    await files.trash(record.id, { principal });
    await runWorker({ once: true, options });

    const trashed = await files.get(
      record.id,
      { principal },
      { includeTrashed: true },
    );
    assert.ok(trashed.trashedAt);
    assert.equal(
      trashed.variants.some((variant) => variant.status === 'ready'),
      false,
    );

    const restored = await files.restore(record.id, { principal });
    assert.equal(restored.trashedAt, null);

    let ready: Awaited<ReturnType<typeof files.get>> | undefined;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await runWorker({ once: true, options });
      const current = await files.get(record.id, { principal });
      if (current.processingState === 'ready' && current.variants.length > 0) {
        ready = current;
        break;
      }
    }
    assert.ok(
      ready,
      'expected processingState ready with variants after restore',
    );
    assert.ok(ready.variants.some((v) => v.name === 'thumbnail'));
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
