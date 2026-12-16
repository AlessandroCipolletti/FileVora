import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ResolvedConfig } from '../config/load.js';
import { ERROR_CATALOG, type ErrorCode } from '../errors/catalog.js';
import { fail, isFileSdkError } from '../errors/error.js';
import { nowIso } from '../ids.js';
import type { Sql } from '../metadata/sqlite.js';
import { readAll } from '../storage/stage.js';
import { currentTelemetry, traceStep } from '../telemetry/index.js';
import type { StorageDriver } from '../types/index.js';
import { updateJobRow } from '../jobs/store.js';
import {
  deliverRecordedEvent,
  publishCommittedWake,
  recordAssetEvent,
  type RecordedEvent,
} from '../webhooks/notify.js';
import { hasDescriptionSubjectColumn } from '../metadata/description-subject-column.js';
import type { SubjectBox } from '../smart-crop/subject-box.js';
import { descriptionAdmit } from './admit.js';
import { embedAsset } from './embed-asset.js';
import { askGemini } from './gemini.js';

const LONG_LIMIT = 3000;
const SHORT_LIMIT = 300;
const TAG_LIMIT = 12;

const VISUAL = ['subject', 'action', 'style', 'purpose', 'emotion'] as const;
const AUDIO = ['kind', 'language'] as const;
const TEXT = ['subject', 'purpose', 'language'] as const;
const KINDS = new Set(['music', 'sound-effects', 'speech']);

interface AssetRow {
  id: string;
  tenant_id: string;
  original_name: string;
  detected_mime: string | null;
  declared_mime: string;
  original_object_key: string | null;
  bytes: number | null;
  describe_requested: number | null;
  description_status: string | null;
  trashed_at: string | null;
}

/** Assets whose description is running in this process. A second trigger must not call Gemini again. */
const running = new Set<string>();

export async function runAssetDescription(
  sql: Sql,
  storage: StorageDriver,
  config: ResolvedConfig,
  fileId: string,
  options: DescribeRunOptions = {},
): Promise<DescribeOutcome> {
  if (running.has(fileId)) return { outcome: 'skipped' };
  running.add(fileId);
  try {
    return await describeAsset(sql, storage, config, fileId, options);
  } finally {
    running.delete(fileId);
  }
}

export interface DescribeRunOptions {
  allowOriginal?: boolean;
  /**
   * The `describe` job row to finish in the same transaction as the
   * description's terminal file update and event (ADR 0035 outbox).
   */
  jobId?: string;
}

export type DescribeOutcome =
  | { outcome: 'done' | 'skipped' }
  | { outcome: 'failed'; errorCode: string; errorMessage: string };

/**
 * Terminal description write: the file row, the job row (when one exists),
 * and the event commit together; the webhook push runs after commit.
 */
async function commitDescription(
  sql: Sql,
  config: ResolvedConfig,
  target: { fileId: string; tenantId: string },
  event: 'description.completed' | 'description.failed',
  fileUpdate: () => Promise<void>,
  job: { jobId?: string; errorCode?: string; errorMessage?: string },
): Promise<void> {
  let recorded: RecordedEvent | undefined;
  try {
    await sql.transaction(async () => {
      await fileUpdate();
      if (job.jobId) {
        await updateJobRow(sql, job.jobId, {
          state: event === 'description.failed' ? 'failed' : 'succeeded',
          ...(job.errorCode
            ? { errorCode: job.errorCode, errorMessage: job.errorMessage ?? '' }
            : {}),
        });
      }
      recorded = await recordAssetEvent(sql, config, target, event, {
        deferWake: true,
      });
    });
  } catch {
    // Same as before 1.3: keep the file state even when the log write fails.
    await fileUpdate().catch(() => undefined);
    return;
  }
  if (recorded) {
    await publishCommittedWake(config, target.tenantId);
    await deliverRecordedEvent(sql, config, recorded);
  }
}

async function describeAsset(
  sql: Sql,
  storage: StorageDriver,
  config: ResolvedConfig,
  fileId: string,
  options: DescribeRunOptions,
): Promise<DescribeOutcome> {
  const row = await sql.get<AssetRow>(
    `SELECT id, tenant_id, original_name, detected_mime, declared_mime, original_object_key,
            bytes, describe_requested, description_status, trashed_at
     FROM files WHERE id = ?`,
    [fileId],
  );
  if (!row || row.describe_requested !== 1) return { outcome: 'skipped' };
  // No description/embedding writes while trashed.
  if (row.trashed_at) return { outcome: 'skipped' };
  if (
    row.description_status === 'done' ||
    row.description_status === 'failed'
  ) {
    return { outcome: 'skipped' };
  }
  const mime = row.detected_mime || row.declared_mime;
  let release: (() => void | Promise<void>) | undefined;
  try {
    const source = await sourceBytes(
      sql,
      storage,
      config,
      row,
      mime,
      options.allowOriginal === true,
    );
    if (!source) return { outcome: 'skipped' };
    const decision = await descriptionAdmit()?.({
      tenantId: row.tenant_id,
      fileId,
    });
    if (decision && decision.accept === false) {
      const text = ERROR_CATALOG.DESCRIPTION_FAILED.message;
      await commitDescription(
        sql,
        config,
        { fileId, tenantId: row.tenant_id },
        'description.failed',
        async () => {
          await sql.run(
            `UPDATE files SET description_status = 'failed', description_error = ?, updated_at = ? WHERE id = ?`,
            [text, nowIso(), fileId],
          );
        },
        {
          ...(options.jobId ? { jobId: options.jobId } : {}),
          errorCode: 'DESCRIPTION_FAILED',
          errorMessage: text,
        },
      );
      return {
        outcome: 'failed',
        errorCode: 'DESCRIPTION_FAILED',
        errorMessage: text,
      };
    }
    release = decision?.release;
    const subjectBox =
      config.smartCrop.useDescriptions && config.descriptions.enabled;
    const { short, long, tags, subject } = await describeBytes({
      apiKey: config.descriptions.apiKey,
      model: config.descriptions.model,
      mime,
      sourceMime: source.mime,
      bytes: source.bytes,
      retryDelayMs: config.descriptions.retryDelayMs,
      ...(subjectBox ? { subjectBox: true } : {}),
      ...(config.descriptions.fetchImpl
        ? { fetchImpl: config.descriptions.fetchImpl }
        : {}),
    });
    const now = nowIso();
    const storeSubject = subjectBox && (await hasDescriptionSubjectColumn(sql));
    // Tags and the embedding land before `done`, so a reader that sees `done` also finds them.
    await sql.transaction(async () => {
      if (storeSubject) {
        await sql.run(
          `UPDATE files SET description_long = ?, description_short = ?,
           description_subject_json = ?,
           description_error = NULL, description_model = ?, updated_at = ? WHERE id = ?`,
          [
            long,
            short,
            subject ? JSON.stringify(subject) : null,
            config.descriptions.model,
            now,
            fileId,
          ],
        );
      } else {
        await sql.run(
          `UPDATE files SET description_long = ?, description_short = ?,
           description_error = NULL, description_model = ?, updated_at = ? WHERE id = ?`,
          [long, short, config.descriptions.model, now, fileId],
        );
      }
      await sql.run(
        `DELETE FROM filevora_asset_tags WHERE asset_id = ? AND (origin IS NULL OR origin = 'gemini')`,
        [fileId],
      );
      for (const tag of tags) {
        await sql.run(
          `INSERT INTO filevora_asset_tags (asset_id, tag, category, origin) VALUES (?, ?, ?, 'gemini')`,
          [fileId, tag.tag, tag.category],
        );
      }
    });
    await embedAsset(sql, storage, config, row, mime, {
      short,
      long,
      tags,
    });
    const finished = nowIso();
    await commitDescription(
      sql,
      config,
      { fileId, tenantId: row.tenant_id },
      'description.completed',
      async () => {
        await sql.run(
          `UPDATE files SET description_status = 'done', description_error = NULL,
           described_at = ?, updated_at = ? WHERE id = ?`,
          [finished, finished, fileId],
        );
      },
      { ...(options.jobId ? { jobId: options.jobId } : {}) },
    );
    return { outcome: 'done' };
  } catch (error) {
    await Promise.resolve(release?.()).catch(() => undefined);
    const text = descriptionFailureText(error);
    const code =
      isFileSdkError(error) && error.code in ERROR_CATALOG
        ? error.code
        : 'DESCRIPTION_FAILED';
    await commitDescription(
      sql,
      config,
      { fileId, tenantId: row.tenant_id },
      'description.failed',
      async () => {
        await sql.run(
          `UPDATE files SET description_status = 'failed', description_error = ?, updated_at = ? WHERE id = ?`,
          [text, nowIso(), fileId],
        );
      },
      {
        ...(options.jobId ? { jobId: options.jobId } : {}),
        errorCode: code,
        errorMessage: text,
      },
    );
    return { outcome: 'failed', errorCode: code, errorMessage: text };
  }
}

/** The Gemini call, prompt, clipping and tag rules a description job uses, without any storage. */
export async function describeBytes(input: {
  apiKey: string;
  model: string;
  mime: string;
  /** The type of the bytes sent when it differs from the asset type (a derivative). */
  sourceMime?: string;
  bytes: Uint8Array;
  retryDelayMs?: number;
  fetchImpl?: typeof fetch;
  /** Ask the same Gemini call for a subject box. Off leaves the prompt unchanged. */
  subjectBox?: boolean;
}): Promise<{
  short: string;
  long: string;
  tags: Array<{ category: string; tag: string }>;
  subject?: SubjectBox | null;
}> {
  const subjectBox = input.subjectBox === true;
  const result = await askGemini({
    apiKey: input.apiKey,
    model: input.model,
    mimeType: input.sourceMime ?? input.mime,
    bytes: input.bytes,
    prompt: descriptionPrompt(input.mime, subjectBox),
    ...(subjectBox ? { subjectBox: true } : {}),
    ...(input.retryDelayMs !== undefined
      ? { retryDelayMs: input.retryDelayMs }
      : {}),
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });
  return {
    tags: normaliseTags(result.tags, input.mime),
    long: clip(result.descriptionLong, LONG_LIMIT),
    short: clip(result.descriptionShort, SHORT_LIMIT),
    ...(subjectBox ? { subject: result.subject ?? null } : {}),
  };
}

/** Catalog text only. Provider messages can name a key, a project, or a quota. */
function descriptionFailureText(error: unknown): string {
  if (isFileSdkError(error) && error.code in ERROR_CATALOG) {
    return ERROR_CATALOG[error.code as ErrorCode].message;
  }
  return ERROR_CATALOG.DESCRIPTION_FAILED.message;
}

/**
 * Gemini description prompt. `subjectBox: false` is the historical text.
 * `true` appends a subject-box instruction to that same string.
 */
export function descriptionPrompt(mime: string, subjectBox = false): string {
  const categories = allowedCategories(mime).join(', ');
  const lines = [
    `MEDIA: ${mime}`,
    'Describe this asset for a private media library.',
    `description_long is at most ${LONG_LIMIT} characters.`,
    `description_short is at most ${SHORT_LIMIT} characters.`,
    `tags use only these categories: ${categories}.`,
    'Image and video tags cover subject, action, style, purpose, and emotion.',
    'Purpose examples: family memory photo, landscape, artwork, advertising video, product shot, wedding, tutorial, screenshot.',
    'Emotion examples: joyful, scary, calm.',
    'Audio kind is music, sound-effects, or speech. Speech also gets a language tag (ISO code or name). Speech descriptions summarise what is said. Music and effects describe the sound.',
    'Text and PDF tags cover subject, purpose, and language. The descriptions are summaries.',
    'Lowercase the tags. At most 12 tags. Do not invent categories.',
  ];
  if (subjectBox) {
    lines.push(
      'Also return subject as { x, y, width, height }, normalized to the image, origin top-left, each number from 0 to 1.',
      'Omit subject when you cannot place that box.',
    );
  }
  return lines.join(' ');
}

async function sourceBytes(
  sql: Sql,
  storage: StorageDriver,
  config: ResolvedConfig,
  row: AssetRow,
  mime: string,
  allowOriginal: boolean,
): Promise<{ bytes: Uint8Array; mime: string } | null> {
  const variant = await sql.get<{ storage_key: string; mime: string }>(
    `SELECT storage_key, mime FROM variants
     WHERE file_id = ? AND name = 'optimized' AND status = 'ready'`,
    [row.id],
  );
  if (!variant && !allowOriginal && /^(image|video|audio)\//.test(mime)) {
    return null;
  }
  const key = variant?.storage_key ?? row.original_object_key;
  const sourceMime = variant?.mime ?? mime;
  if (!key) throw new Error('The asset has no bytes to describe.');
  const bytes = await readAll(await storage.getObject(key));
  if (mime.startsWith('audio/')) {
    const mono = await monoAudio(bytes, config.processing.ffmpegPath);
    if (mono) return { bytes: mono, mime: 'audio/mp4' };
  }
  if (mime.startsWith('video/') && config.descriptions.videoHeight !== 720) {
    const scaled = await scaleVideo(
      bytes,
      config.processing.ffmpegPath,
      config.descriptions.videoHeight,
    );
    if (scaled) return { bytes: scaled, mime: 'video/mp4' };
  }
  return { bytes, mime: sourceMime };
}

function allowedCategories(mime: string): readonly string[] {
  if (mime.startsWith('image/') || mime.startsWith('video/')) return VISUAL;
  if (mime.startsWith('audio/')) return AUDIO;
  return TEXT;
}

export function normaliseTags(
  tags: Array<{ category: string; tag: string }>,
  mime: string,
): Array<{ category: string; tag: string }> {
  const allowed = new Set(allowedCategories(mime));
  const seen = new Set<string>();
  const output: Array<{ category: string; tag: string }> = [];
  for (const entry of tags) {
    const category = entry.category.trim().toLowerCase();
    const tag = entry.tag.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!allowed.has(category) || !/^[a-z0-9][a-z0-9 -]{0,40}$/.test(tag)) {
      continue;
    }
    if (category === 'kind' && !KINDS.has(tag)) continue;
    const key = `${category}:${tag}`;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push({ category, tag });
    if (output.length >= TAG_LIMIT) break;
  }
  return output;
}

export function clip(value: string, max: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return (space > max * 0.6 ? cut.slice(0, space) : cut).trim();
}

function monoAudio(
  bytes: Uint8Array,
  ffmpeg: string,
): Promise<Uint8Array | undefined> {
  return transcode(
    bytes,
    ffmpeg,
    ['-ac', '1', '-c:a', 'aac', '-b:a', '64k'],
    'm4a',
  );
}

function scaleVideo(
  bytes: Uint8Array,
  ffmpeg: string,
  height: number,
): Promise<Uint8Array | undefined> {
  return transcode(
    bytes,
    ffmpeg,
    [
      '-vf',
      `scale=-2:${height}`,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-an',
    ],
    'mp4',
  );
}

function transcode(
  bytes: Uint8Array,
  ffmpeg: string,
  args: string[],
  extension: string,
): Promise<Uint8Array | undefined> {
  if (!currentTelemetry().active) {
    return spawnTranscode(bytes, ffmpeg, args, extension);
  }
  return traceStep(
    'ffmpeg',
    'filevora.processing.ffmpeg',
    {
      'filevora.ffmpeg.operation': extension === 'mp4' ? 'transcode' : 'audio',
    },
    async (span) => {
      const body = await spawnTranscode(bytes, ffmpeg, args, extension);
      // A failed run resolves `undefined` (the description goes on without
      // the rendition); the step span still records the failure.
      if (body === undefined && span.recording)
        span.fail(fail('FFMPEG_FAILED'));
      return body;
    },
  );
}

function spawnTranscode(
  bytes: Uint8Array,
  ffmpeg: string,
  args: string[],
  extension: string,
): Promise<Uint8Array | undefined> {
  const work = mkdtempSync(path.join(tmpdir(), 'filevora-describe-'));
  const input = path.join(work, 'in.bin');
  const output = path.join(work, `out.${extension}`);
  writeFileSync(input, bytes);
  return new Promise((resolve) => {
    const child = spawn(ffmpeg, ['-y', '-i', input, ...args, output], {
      stdio: 'ignore',
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.on('error', () => {
      clearTimeout(timer);
      rmSync(work, { recursive: true, force: true });
      resolve(undefined);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const body = code === 0 ? readFileSync(output) : undefined;
      rmSync(work, { recursive: true, force: true });
      resolve(body);
    });
  });
}
