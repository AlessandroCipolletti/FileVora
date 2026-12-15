/**
 * Dedup scan and backfill CLI (ADR 0039 step 06).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runCli } from '../dist/cli/main.js';
import { sha256, tenantPath } from '../dist/ids.js';
import { createS3Storage } from '../dist/storage/s3.js';
import type { StorageDriver } from '../dist/types/index.js';
import type { Files } from '../dist/server/index.js';
import { uploadPng } from './trash-helpers.ts';
import { startLocalStack } from './local-stack.ts';

const principal = { id: 'user-dedup-bf', tenantId: 'tenant-dedup-bf' };

function openMeta(dir: string): DatabaseSync {
  return new DatabaseSync(path.join(dir, 'meta.sqlite'));
}

async function objectKeys(
  storage: StorageDriver,
  prefix: string,
): Promise<string[]> {
  const listed = await storage.list(prefix);
  return listed
    .map((item) => item.key)
    .filter((key) => key.startsWith(prefix))
    .sort();
}

function envFor(stack: {
  files: Files;
  emulatorUrl: string;
}): Record<string, string> {
  const s3 = stack.files.config.storage.s3;
  return {
    FILEVORA_ENV: 'test',
    FILEVORA_DATABASE_URL: stack.files.config.database.url ?? '',
    REDIS_URL: stack.files.config.queue.redisUrl ?? '',
    FILEVORA_S3_ENDPOINT: s3.endpoint ?? '',
    FILEVORA_S3_BUCKET: s3.bucket,
    FILEVORA_S3_REGION: s3.region ?? 'us-east-1',
    FILEVORA_S3_ACCESS_KEY_ID: s3.accessKeyId ?? 'test',
    FILEVORA_S3_SECRET_ACCESS_KEY: s3.secretAccessKey ?? 'test',
    FILEVORA_S3_FORCE_PATH_STYLE: 'true',
  };
}

async function cli(
  argv: string[],
  env: Record<string, string>,
): Promise<{ code: number; stdout: string }> {
  const stdout: string[] = [];
  const code = await runCli(argv, env, {
    stdout: (line) => stdout.push(line),
    stderr: () => undefined,
  });
  return { code, stdout: stdout.join('') };
}

function cliJson(stdout: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  assert.ok(start >= 0 && end > start, `expected JSON in stdout: ${stdout}`);
  return JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>;
}

test('dedup scan is read-only; backfill registers then collapse deletes extras', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-dedup-bf-'));
  const stack = await startLocalStack(dir, {
    dedup: { mode: 'off' },
    processing: { mode: 'sync', spawn: 'never' },
  });
  const storage = createS3Storage(stack.files.config.storage.s3);
  const env = envFor(stack);
  try {
    const first = await uploadPng(stack.files, principal, {
      filename: 'a.png',
    });
    const second = await uploadPng(stack.files, principal, {
      filename: 'b.png',
    });
    assert.notEqual(first.id, second.id);
    assert.equal(first.checksum, second.checksum);

    const dbBefore = openMeta(dir);
    const assetsBefore = (
      dbBefore.prepare('SELECT COUNT(*) AS n FROM filevora_assets').get() as {
        n: number;
      }
    ).n;
    const contentsBefore = (
      dbBefore.prepare('SELECT COUNT(*) AS n FROM filevora_contents').get() as {
        n: number;
      }
    ).n;
    const prefix = `${tenantPath(principal.tenantId)}/`;
    const keysBefore = await objectKeys(storage, prefix);
    dbBefore.close();

    const scan = await cli(
      ['dedup', 'scan', '--tenant', principal.tenantId, '--json'],
      env,
    );
    assert.equal(scan.code, 0);
    const scanBody = cliJson(scan.stdout) as {
      groups: number;
      files: number;
      potentialSavingsBytes: number;
    };
    assert.equal(scanBody.groups, 1);
    assert.equal(scanBody.files, 2);
    assert.ok(scanBody.potentialSavingsBytes > 0);

    const dbAfterScan = openMeta(dir);
    assert.equal(
      (
        dbAfterScan
          .prepare('SELECT COUNT(*) AS n FROM filevora_assets')
          .get() as { n: number }
      ).n,
      assetsBefore,
    );
    assert.equal(
      (
        dbAfterScan
          .prepare('SELECT COUNT(*) AS n FROM filevora_contents')
          .get() as {
          n: number;
        }
      ).n,
      contentsBefore,
    );
    dbAfterScan.close();
    assert.deepEqual(await objectKeys(storage, prefix), keysBefore);

    const dry = await cli(
      [
        'dedup',
        'backfill',
        '--tenant',
        principal.tenantId,
        '--dry-run',
        '--json',
      ],
      env,
    );
    assert.equal(dry.code, 0);
    const dryBody = cliJson(dry.stdout) as {
      contentsRegistered: number;
      filesLinked: number;
    };
    assert.ok(dryBody.contentsRegistered >= 1);
    assert.ok(dryBody.filesLinked >= 1);
    assert.equal(
      (
        openMeta(dir)
          .prepare('SELECT COUNT(*) AS n FROM filevora_contents')
          .get() as { n: number }
      ).n,
      contentsBefore,
    );

    const register = await cli(
      ['dedup', 'backfill', '--tenant', principal.tenantId, '--json'],
      env,
    );
    assert.equal(register.code, 0);
    const regBody = cliJson(register.stdout) as {
      filesLinked: number;
      collapse: boolean;
    };
    assert.equal(regBody.collapse, false);
    assert.ok(regBody.filesLinked >= 1);

    const dbReg = openMeta(dir);
    const canonical = first.createdAt <= second.createdAt ? first : second;
    const canonicalRow = dbReg
      .prepare(
        'SELECT content_id, original_object_key FROM filevora_assets WHERE id = ?',
      )
      .get(canonical.id) as {
      content_id: string | null;
      original_object_key: string | null;
    };
    const duplicateId = canonical.id === first.id ? second.id : first.id;
    const dupRow = dbReg
      .prepare('SELECT content_id FROM filevora_assets WHERE id = ?')
      .get(duplicateId) as { content_id: string | null };
    assert.ok(canonicalRow.content_id);
    assert.equal(dupRow.content_id, null);
    const keyUnchanged = canonicalRow.original_object_key;
    dbReg.close();

    const collapse = await cli(
      [
        'dedup',
        'backfill',
        '--tenant',
        principal.tenantId,
        '--collapse',
        '--json',
      ],
      env,
    );
    assert.equal(collapse.code, 0);
    assert.match(collapse.stdout, /Dedup collapse summary/);
    const collapseBody = cliJson(collapse.stdout) as {
      filesRepointed: number;
      groupsCollapsed: number;
    };
    assert.ok(collapseBody.filesRepointed >= 1);

    const dbCollapsed = openMeta(dir);
    for (const id of [first.id, second.id]) {
      const row = dbCollapsed
        .prepare(
          'SELECT content_id, original_object_key FROM filevora_assets WHERE id = ?',
        )
        .get(id) as {
        content_id: string | null;
        original_object_key: string | null;
      };
      assert.equal(row.content_id, canonicalRow.content_id);
      assert.equal(row.original_object_key, keyUnchanged);
    }
    dbCollapsed.close();

    const keysAfter = await objectKeys(storage, prefix);
    assert.ok(keysAfter.length < keysBefore.length);

    const again = await cli(
      [
        'dedup',
        'backfill',
        '--tenant',
        principal.tenantId,
        '--collapse',
        '--json',
      ],
      env,
    );
    assert.equal(again.code, 0);
    const againBody = cliJson(again.stdout) as {
      filesRepointed: number;
      groupsCollapsed: number;
    };
    assert.equal(againBody.filesRepointed, 0);
    assert.equal(againBody.groupsCollapsed, 0);
  } finally {
    await storage.close?.();
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('collapse skips a group when the canonical object bytes do not match checksum', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-dedup-bf-bad-'));
  const stack = await startLocalStack(dir, {
    dedup: { mode: 'off' },
    processing: { mode: 'sync', spawn: 'never' },
  });
  const storage = createS3Storage(stack.files.config.storage.s3);
  const env = envFor(stack);
  try {
    await uploadPng(stack.files, principal, { filename: 'one.png' });
    await uploadPng(stack.files, principal, { filename: 'two.png' });
    await cli(
      ['dedup', 'backfill', '--tenant', principal.tenantId, '--json'],
      env,
    );

    const db = openMeta(dir);
    const canonical = db
      .prepare(
        `SELECT id, original_object_key, checksum FROM filevora_assets
         WHERE tenant_id = ? ORDER BY created_at ASC, id ASC LIMIT 1`,
      )
      .get(principal.tenantId) as {
      id: string;
      original_object_key: string;
      checksum: string;
    };
    await storage.putObject({
      key: canonical.original_object_key,
      body: Buffer.from('tampered'),
      contentType: 'image/png',
    });
    db.close();

    const collapsed = await cli(
      [
        'dedup',
        'backfill',
        '--tenant',
        principal.tenantId,
        '--collapse',
        '--json',
      ],
      env,
    );
    assert.equal(collapsed.code, 0);
    const body = cliJson(collapsed.stdout) as {
      errors: Array<{ message: string }>;
      filesRepointed: number;
    };
    assert.equal(body.filesRepointed, 0);
    assert.ok(body.errors.length >= 1);

    const keys = await objectKeys(
      storage,
      `${tenantPath(principal.tenantId)}/`,
    );
    assert.ok(keys.length >= 2);
    assert.notEqual(sha256(Buffer.from('tampered')), canonical.checksum);
  } finally {
    await storage.close?.();
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dedup scan JSON matches cli-output.schema.json branch', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'filevora-dedup-bf-schema-'));
  const stack = await startLocalStack(dir, { dedup: { mode: 'off' } });
  try {
    const env = envFor(stack);
    const { stdout } = await cli(
      ['dedup', 'scan', '--tenant', principal.tenantId, '--json'],
      env,
    );
    const value = cliJson(stdout);
    const schema = JSON.parse(
      readFileSync(
        new URL('../../../schemas/cli-output.schema.json', import.meta.url),
        'utf8',
      ),
    ) as { oneOf: Array<{ title?: string; required?: string[] }> };
    const branch = schema.oneOf.find(
      (node) => node.title === 'Dedup scan report',
    );
    assert.ok(branch);
    for (const key of branch!.required ?? []) {
      assert.ok(key in value, `missing ${key}`);
    }
  } finally {
    await stack.files.close();
    await stack.closeEmulator();
    rmSync(dir, { recursive: true, force: true });
  }
});
