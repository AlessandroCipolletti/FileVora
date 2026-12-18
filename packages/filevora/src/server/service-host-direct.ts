import type { DedupMode, FileRecord } from '../types/index.js';
import type {
  DirectUploadGrant,
  SessionRow,
  UploadProbe,
} from './service-model.js';
import type { RequestContext } from './request-context.js';

export interface HostDirect {
  createDirectUpload(
    input: {
      filename: string;
      mimeType: string;
      bytes: number;
      mode?: 'single' | 'multipart';
      preset?: string;
      describe?: boolean;
      metadata?: Record<string, string>;
      attrs?: Record<string, string>;
      onDuplicate?: DedupMode;
      parentId?: string | null;
    },
    ctx: RequestContext,
  ): Promise<DirectUploadGrant>;
  grantDirectUpload(
    input: {
      filename: string;
      mimeType: string;
      bytes: number;
      mode?: 'single' | 'multipart';
      preset?: string;
      describe?: boolean;
      metadata?: Record<string, string>;
      attrs?: Record<string, string>;
      onDuplicate?: DedupMode;
      parentId?: string | null;
    },
    ctx: RequestContext,
  ): Promise<DirectUploadGrant>;
  completeDirectUpload(
    sessionId: string,
    input: {
      parts?: Array<{ partNumber: number; etag: string }>;
      describe?: boolean;
      onDuplicate?: DedupMode;
    },
    ctx: RequestContext,
  ): Promise<FileRecord>;
  meteredUpload(
    ctx: RequestContext,
    run: (probe: UploadProbe | undefined) => Promise<FileRecord>,
    known?: UploadProbe,
  ): Promise<FileRecord>;
  verifyDirectUpload(
    sessionId: string,
    input: {
      parts?: Array<{ partNumber: number; etag: string }>;
      describe?: boolean;
      onDuplicate?: DedupMode;
    },
    ctx: RequestContext,
    probe?: UploadProbe,
  ): Promise<FileRecord>;
  completeS3(
    session: SessionRow,
    input: {
      parts?: Array<{ partNumber: number; etag: string }>;
      checksum?: string;
    },
    ctx: RequestContext,
  ): Promise<FileRecord>;
}
