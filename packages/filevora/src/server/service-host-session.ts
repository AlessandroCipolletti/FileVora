import type {
  CreateUploadInput,
  SessionRow,
  UploadProbe,
} from './service-model.js';
import type { FileRecord, Principal, Upload } from '../types/index.js';
import type { RequestContext } from './request-context.js';

export interface HostSession {
  createUpload(input: CreateUploadInput, ctx: RequestContext): Promise<Upload>;
  openUploadSession(
    input: CreateUploadInput,
    ctx: RequestContext,
  ): Promise<Upload>;
  partUploadUrls(
    sessionId: string,
    ctx: RequestContext,
  ): Promise<Record<string, string>>;
  signSessionParts(
    sessionId: string,
    ctx: RequestContext,
  ): Promise<Record<string, string>>;
  getUpload(id: string, ctx: RequestContext): Promise<Upload>;
  writePart(
    sessionId: string,
    partNumber: number,
    body: Uint8Array,
    ctx: RequestContext,
  ): Promise<{ partNumber: number; etag: string; bytes: number }>;
  storePart(
    sessionId: string,
    partNumber: number,
    body: Uint8Array,
    ctx: RequestContext,
  ): Promise<{ partNumber: number; etag: string; bytes: number }>;
  completeUpload(
    sessionId: string,
    input: {
      parts?: Array<{ partNumber: number; etag: string }>;
      checksum?: string;
    },
    ctx: RequestContext,
  ): Promise<FileRecord>;
  assembleUpload(
    sessionId: string,
    input: {
      parts?: Array<{ partNumber: number; etag: string }>;
      checksum?: string;
    },
    ctx: RequestContext,
    probe?: UploadProbe,
  ): Promise<FileRecord>;
  abortUpload(sessionId: string, ctx: RequestContext): Promise<void>;
  abortSession(sessionId: string, ctx: RequestContext): Promise<void>;
  mapSession(row: SessionRow): Promise<Upload>;
  requireSession(id: string, principal: Principal): Promise<SessionRow>;
  assertSessionOpen(session: SessionRow): Promise<void>;
}
