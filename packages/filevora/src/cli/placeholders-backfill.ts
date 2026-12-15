/**
 * Placeholder backfill CLI (ADR 0041 step 07). Fills missing placeholder_json on
 * content rows from thumbnail / poster variants when possible.
 */
import type { ResolvedConfig } from '../config/load.js';
import { openBackend } from '../metadata/backend.js';
import type { Sql } from '../metadata/sqlite.js';
import { parsePlaceholderJson } from '../placeholders/store.js';
import {
  backfillPlaceholderForFile,
  countMissingPlaceholders,
  parsePlaceholderKinds,
  placeholderKindFromMime,
  representativeFile,
  type PlaceholderBackfillKind,
} from '../placeholders/backfill.js';
import { openStorage } from '../storage/stage.js';

const BATCH = 50;
const RATE_LIMIT_MS = 20;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tenantClause(tenantId: string | undefined, params: unknown[]): string {
  if (!tenantId) return '';
  params.push(tenantId);
  return ' AND tenant_id = ?';
}

function kindMimeSql(kinds: readonly PlaceholderBackfillKind[]): string {
  const clauses: string[] = [];
  if (kinds.includes('image')) clauses.push(`c.detected_mime LIKE 'image/%'`);
  if (kinds.includes('video')) clauses.push(`c.detected_mime LIKE 'video/%'`);
  if (kinds.includes('pdf'))
    clauses.push(`c.detected_mime = 'application/pdf'`);
  return clauses.length > 0 ? `(${clauses.join(' OR ')})` : '(0=1)';
}

interface ContentRow {
  id: string;
  tenant_id: string;
  detected_mime: string | null;
  placeholder_json: string | null;
}

export interface PlaceholdersBackfillReport {
  ok: true;
  dryRun: boolean;
  scanned: number;
  candidates: number;
  skipped: number;
  filled: number;
  failed: number;
  resumeAfter?: { tenantId: string; contentId: string };
  tenantId?: string;
  kinds: PlaceholderBackfillKind[];
}

async function loadContentBatch(
  sql: Sql,
  input: {
    tenantId?: string;
    kinds: PlaceholderBackfillKind[];
    cursorTenant: string;
    cursorId: string;
    limit: number;
  },
): Promise<ContentRow[]> {
  const params: unknown[] = [];
  const tenantFilter = tenantClause(input.tenantId, params);
  const mimeFilter = kindMimeSql(input.kinds);
  params.push(
    input.cursorTenant,
    input.cursorTenant,
    input.cursorId,
    input.limit,
  );
  return sql.all<ContentRow>(
    `SELECT c.id, c.tenant_id, c.detected_mime, c.placeholder_json
     FROM filevora_contents c
     WHERE (c.placeholder_json IS NULL OR c.placeholder_json = '')
       AND ${mimeFilter}
       ${tenantFilter}
       AND (
         c.tenant_id > ? OR (c.tenant_id = ? AND c.id > ?)
       )
     ORDER BY c.tenant_id ASC, c.id ASC
     LIMIT ?`,
    params,
  );
}

export async function runPlaceholdersBackfill(
  config: ResolvedConfig,
  input: {
    tenantId?: string;
    kinds?: string;
    dryRun?: boolean;
    limit?: number;
    resumeAfter?: { tenantId: string; contentId: string };
    onProgress?: (line: string) => void;
  } = {},
): Promise<PlaceholdersBackfillReport> {
  const dryRun = input.dryRun === true;
  const kinds = parsePlaceholderKinds(input.kinds);
  const maxItems =
    input.limit !== undefined && Number.isFinite(input.limit) && input.limit > 0
      ? Math.floor(input.limit)
      : undefined;
  const report: PlaceholdersBackfillReport = {
    ok: true,
    dryRun,
    scanned: 0,
    candidates: 0,
    skipped: 0,
    filled: 0,
    failed: 0,
    kinds,
    ...(input.tenantId ? { tenantId: input.tenantId } : {}),
  };

  if (!config.placeholders.enabled) {
    return report;
  }

  const sql = await openBackend(config);
  const storage = await openStorage(config.storage);
  let cursorTenant = input.resumeAfter?.tenantId ?? '';
  let cursorId = input.resumeAfter?.contentId ?? '';
  const paths = {
    ffmpeg: config.processing.ffmpegPath,
    ffprobe: config.processing.ffprobePath,
  };
  const timeoutMs = config.queue.timeoutSeconds * 1000;

  try {
    let remaining = maxItems;
    for (;;) {
      const batchLimit =
        remaining !== undefined ? Math.min(BATCH, remaining) : BATCH;
      if (remaining !== undefined && batchLimit <= 0) break;
      const rows = await loadContentBatch(sql, {
        tenantId: input.tenantId,
        kinds,
        cursorTenant,
        cursorId,
        limit: batchLimit,
      });
      if (rows.length === 0) break;
      const last = rows.at(-1)!;
      cursorTenant = last.tenant_id;
      cursorId = last.id;
      report.resumeAfter = {
        tenantId: cursorTenant,
        contentId: cursorId,
      };

      for (const row of rows) {
        if (remaining !== undefined && remaining <= 0) break;
        report.scanned += 1;
        if (remaining !== undefined) remaining -= 1;

        if (parsePlaceholderJson(row.placeholder_json)) {
          report.skipped += 1;
          continue;
        }
        const kind = placeholderKindFromMime(row.detected_mime);
        if (!kind || !kinds.includes(kind)) {
          report.skipped += 1;
          continue;
        }
        if (kind === 'pdf' && config.placeholders.pdf === 'off') {
          report.skipped += 1;
          continue;
        }

        report.candidates += 1;
        if (dryRun) continue;

        const file = await representativeFile(sql, row.id);
        if (!file) {
          report.failed += 1;
          continue;
        }
        try {
          const placeholder = await backfillPlaceholderForFile({
            sql,
            storage,
            config,
            file,
            paths,
            timeoutMs,
          });
          if (placeholder) report.filled += 1;
          else report.failed += 1;
        } catch {
          report.failed += 1;
        }
        await sleep(RATE_LIMIT_MS);
      }

      if (rows.length < batchLimit) break;
      if (remaining !== undefined && remaining <= 0) break;
    }
    input.onProgress?.(
      dryRun
        ? `Dry run: ${report.candidates} content row(s) would be backfilled.`
        : `Backfill finished: ${report.filled} filled, ${report.failed} failed.`,
    );
    return report;
  } finally {
    await storage.close?.();
    await sql.close();
  }
}

export interface PlaceholdersDoctorData {
  enabled: boolean;
  missing: Awaited<ReturnType<typeof countMissingPlaceholders>>;
}

export async function collectPlaceholdersDoctorData(
  config: ResolvedConfig,
): Promise<PlaceholdersDoctorData> {
  const sql = await openBackend(config);
  try {
    const missing = await countMissingPlaceholders(sql);
    return {
      enabled: config.placeholders.enabled,
      missing,
    };
  } finally {
    await sql.close();
  }
}
