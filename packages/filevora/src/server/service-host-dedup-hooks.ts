import type { CreateUploadInput } from './service-model.js';
import type { DedupApplyResult } from './dedup.js';
import type {
  DedupMode,
  FileRecord,
  Upload,
  Visibility,
} from '../types/index.js';
import type { RequestContext } from './request-context.js';
import type { Sql } from '../metadata/sqlite.js';

export interface HostDedupHooks {
  tryInstantDedupOnCreate(args: {
    input: CreateUploadInput;
    ctx: RequestContext;
    sql: Sql;
    filename: string;
    mimeType: string;
    preset: string;
    visibility: Visibility;
    metadata: Record<string, string>;
    reservedOwner: string;
    wanted: boolean;
  }): Promise<Upload | null>;
  dedupOnDuplicateFromMeta(raw: string): DedupMode | undefined;
  runDedupIfConfigured(
    input: {
      fileId: string;
      checksum: string;
      bytes: number;
      detectedMime: string;
      tempObjectKey: string | null;
      onDuplicate?: DedupMode;
      isText?: boolean;
      textContent?: string;
    },
    ctx: RequestContext,
  ): Promise<FileRecord | null>;
  finishDedupedUpload(
    deduped: FileRecord,
    fileId: string,
    ctx: RequestContext,
    inline: {
      detectedMime: string;
      bytes: number;
      originalKey: string;
    },
  ): Promise<FileRecord>;
  recordDedupTelemetry(ctx: RequestContext, dedup: DedupApplyResult): void;
  emitDedupWebhooks(
    fileId: string,
    ctx: RequestContext,
    dedup: DedupApplyResult,
    mime: string,
  ): Promise<void>;
}
