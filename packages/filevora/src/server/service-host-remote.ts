import type { DedupMode, FileRecord, Visibility } from '../types/index.js';
import type { RequestContext } from './request-context.js';
import type { WebhookRequest } from '../webhooks/target.js';

export interface HostRemote {
  createFromUrl(
    input: {
      url: string;
      webhook?: WebhookRequest;
      preset?: string;
      visibility?: Visibility;
      describe?: boolean;
      metadata?: Record<string, string>;
      attrs?: Record<string, string>;
      onDuplicate?: DedupMode;
      parentId?: string | null;
    },
    ctx: RequestContext,
  ): Promise<FileRecord>;
  startRemoteImport(
    input: {
      url: string;
      webhook?: WebhookRequest;
      preset?: string;
      visibility?: Visibility;
      describe?: boolean;
      metadata?: Record<string, string>;
      attrs?: Record<string, string>;
      onDuplicate?: DedupMode;
      parentId?: string | null;
    },
    ctx: RequestContext,
  ): Promise<FileRecord>;
  finishRemote(
    fileId: string,
    url: string,
    ctx: RequestContext,
    signal: AbortSignal,
    startedAtMs: number,
  ): Promise<void>;
}
