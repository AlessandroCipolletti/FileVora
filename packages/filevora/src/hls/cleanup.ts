/**
 * Stale HLS package sweep. Publishing deletes the previous package right after
 * the row switch; a crash or a failed delete can leave it behind. This sweep
 * removes every package of a live file that is not the one its `hls` row
 * points at, unless a job that may be writing a package is still active.
 *
 * @experimental HLS output (ADR 0030).
 */
import { findActiveJobForFile } from '../jobs/actions.js';
import type { Sql } from '../metadata/sqlite.js';
import {
  contentOwnsAnyKey,
  isContentTreeObjectKey,
} from '../server/content-ref.js';
import { deleteByPrefix } from '../storage/batch-delete.js';
import type { StorageDriver } from '../types/index.js';
import { HLS_VERSION_NAME, hlsFilePrefix } from './keys.js';
import { readHlsMetadata } from './metadata.js';
import { versionMetadataSelect } from '../metadata/version-columns.js';

/** Job types that may be writing an HLS package for a file. */
const PACKAGE_WRITER_JOB_TYPES = ['hls', 'preset', 'transform'];
const DEFAULT_PAGE = 200;
const DEFAULT_GRACE_MS = 3_600_000;

/** @experimental */
export interface HlsSweepReport {
  checkedFiles: number;
  /** Packages removed (in a dry run: packages that would be removed). */
  deletedPackages: number;
  deletedObjects: number;
}

/**
 * @experimental
 * Visit every live file that has an `hls` version row (any status), an `hls`
 * job, or a `files.preset` in `presetNames` (custom presets that combine stills
 * with `video.hls` and run as `preset` jobs, so a crash during their first
 * publish leaves neither a row nor an `hls` job), `limit` files (default 200)
 * per database page, and delete each package
 * under `{tenant}/{fileId}_hls/` other than the current one. A package is kept
 * while a `hls`, `preset`, or `transform` job of the file is queued or running,
 * and while its newest object is younger than `graceMs` (default 1 hour; skipped
 * when the store reports no modification time). `dryRun` counts and deletes nothing.
 */
export async function sweepStaleHlsPackages(input: {
  sql: Sql;
  storage: StorageDriver;
  limit?: number;
  now?: Date;
  graceMs?: number;
  tenantId?: string;
  dryRun?: boolean;
  /** Preset names whose files are candidates even without an `hls` row or job. */
  presetNames?: readonly string[];
}): Promise<HlsSweepReport> {
  const page = Math.max(1, Math.floor(input.limit ?? DEFAULT_PAGE));
  const nowMs = (input.now ?? new Date()).getTime();
  const graceMs = Math.max(0, input.graceMs ?? DEFAULT_GRACE_MS);
  const report: HlsSweepReport = {
    checkedFiles: 0,
    deletedPackages: 0,
    deletedObjects: 0,
  };
  const presetNames = [...new Set(input.presetNames ?? [])];
  let after = '';
  for (;;) {
    const params: unknown[] = [after];
    if (input.tenantId) params.push(input.tenantId);
    params.push(HLS_VERSION_NAME, ...presetNames, page);
    const rows = await input.sql.all<{ id: string; tenant_id: string }>(
      `SELECT f.id, f.tenant_id FROM files f
       WHERE f.deleted_at IS NULL AND f.trashed_at IS NULL AND f.id > ?
         ${input.tenantId ? 'AND f.tenant_id = ?' : ''}
         AND (
           EXISTS (SELECT 1 FROM variants v WHERE v.file_id = f.id AND v.name = ?)
           OR EXISTS (SELECT 1 FROM filevora_jobs j WHERE j.file_id = f.id AND j.type = 'hls')
           ${presetNames.length > 0 ? `OR f.preset IN (${presetNames.map(() => '?').join(', ')})` : ''}
         )
       ORDER BY f.id
       LIMIT ?`,
      params,
    );
    for (const row of rows) {
      report.checkedFiles += 1;
      await sweepFile(input, row, nowMs, graceMs, report);
    }
    if (rows.length < page) break;
    after = rows[rows.length - 1]?.id ?? after;
  }
  return report;
}

/**
 * Package ids the file's `hls` rows point at, from `metadata_json` and from the
 * master key itself, so unreadable metadata never exposes the live package.
 */
async function livePackageIds(
  sql: Sql,
  fileId: string,
  filePrefix: string,
): Promise<Set<string>> {
  const rows = await sql.all<{
    storage_key: string | null;
    metadata_json: string | null;
  }>(
    `SELECT storage_key, ${await versionMetadataSelect(sql)} FROM variants WHERE file_id = ? AND name = ?`,
    [fileId, HLS_VERSION_NAME],
  );
  const ids = new Set<string>();
  for (const row of rows) {
    const fromMetadata = readHlsMetadata(row.metadata_json)?.packageId;
    if (fromMetadata) ids.add(fromMetadata);
    const key = row.storage_key ?? '';
    if (!key.startsWith(filePrefix)) continue;
    const slash = key.indexOf('/', filePrefix.length);
    if (slash > filePrefix.length) ids.add(key.slice(filePrefix.length, slash));
  }
  return ids;
}

async function sweepFile(
  input: { sql: Sql; storage: StorageDriver; dryRun?: boolean },
  file: { id: string; tenant_id: string },
  nowMs: number,
  graceMs: number,
  report: HlsSweepReport,
): Promise<void> {
  const filePrefix = hlsFilePrefix(file.tenant_id, file.id);
  const listed = await input.storage.list(filePrefix);
  if (listed.length === 0) return;
  const current = await livePackageIds(input.sql, file.id, filePrefix);
  const groups = new Map<string, number>();
  for (const item of listed) {
    const rest = item.key.slice(filePrefix.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) continue;
    const packageId = rest.slice(0, slash);
    if (current.has(packageId)) continue;
    // 0 = unknown age (the store gave no usable modification time).
    const modified = item.modifiedAt ? Date.parse(item.modifiedAt) : Number.NaN;
    groups.set(
      packageId,
      Math.max(
        groups.get(packageId) ?? 0,
        Number.isFinite(modified) ? modified : 0,
      ),
    );
  }
  if (groups.size === 0) return;
  const active = await findActiveJobForFile(
    input.sql,
    file.tenant_id,
    file.id,
    PACKAGE_WRITER_JOB_TYPES,
  );
  if (active) return;
  // A publish may have switched the row after the listing above (and its job
  // finished before the job check): never delete what the row points at now.
  for (const packageId of await livePackageIds(
    input.sql,
    file.id,
    filePrefix,
  )) {
    groups.delete(packageId);
  }
  for (const [packageId, newest] of groups) {
    // Unlike the upload-part orphan sweep, an unknown age is not a reason to
    // keep a package here: only a job of the file writes packages, none is
    // queued or running (checked above), and the row was re-read after that
    // check, so this package is provably unreferenced and not being written.
    // The grace period is an extra margin for stores that report dates.
    if (newest > 0 && nowMs - newest < graceMs) continue;
    const packagePrefix = `${filePrefix}${packageId}/`;
    const packageKeys = listed
      .map((item) => item.key)
      .filter((key) => key.startsWith(packagePrefix));
    // Shared HLS lives under `c/{contentId}/hls/` and is deleted with the
    // content release. A file-prefix package that a content row still names
    // is left in place too.
    if (
      packageKeys.some((key) => isContentTreeObjectKey(key)) ||
      (await contentOwnsAnyKey(input.sql, packageKeys))
    ) {
      continue;
    }
    if (input.dryRun) {
      report.deletedPackages += 1;
      continue;
    }
    try {
      const result = await deleteByPrefix(input.storage, packagePrefix);
      report.deletedObjects += result.deleted;
      if (result.errors.length === 0) report.deletedPackages += 1;
    } catch {
      // Listing failed: the next sweep tries again.
    }
  }
}
