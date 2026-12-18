import type {
  DeliveryResult,
  FileRecord,
  HlsDeliveryResult,
  HlsInfo,
  HlsUrlResult,
} from '../types/index.js';
import type { HlsTarget } from '../hls/delivery.js';
import type { OpenedContent } from './service-model.js';
import type { RequestContext } from './request-context.js';
import type { Telemetry, TelemetrySpan } from '../telemetry/index.js';
import { verifyDeliveryToken } from '../security/delivery.js';

export interface HostDelivery {
  getDeliveryUrls(
    fileId: string,
    input: { expiresInSeconds?: number; baseUrl: string; proxy?: boolean },
    ctx: RequestContext,
  ): Promise<DeliveryResult>;
  mintDeliveryUrls(
    fileId: string,
    input: { expiresInSeconds?: number; baseUrl: string; proxy?: boolean },
    ctx: RequestContext,
  ): Promise<DeliveryResult>;
  openOriginal(
    token: string,
    range?: { start: number; end?: number },
    ip?: string,
  ): Promise<OpenedContent>;
  readOriginal(
    token: string,
    range: { start: number; end?: number } | undefined,
    ip: string | undefined,
    span: TelemetrySpan,
  ): Promise<OpenedContent>;
  openPublic(
    assetId: string,
    version: string,
    range?: { start: number; end?: number },
  ): Promise<OpenedContent>;
  readPublic(
    assetId: string,
    version: string,
    range: { start: number; end?: number } | undefined,
  ): Promise<OpenedContent>;
  openHlsPrivate(
    token: string,
    subPath: string,
    range?: { start: number; end?: number },
  ): Promise<HlsDeliveryResult>;
  openHlsByToken(
    token: string,
    subPath: string,
    range: { start: number; end?: number } | undefined,
    span: TelemetrySpan,
  ): Promise<HlsDeliveryResult>;
  openHlsPublic(
    fileId: string,
    subPath: string,
    range?: { start: number; end?: number },
  ): Promise<HlsDeliveryResult>;
  serveHlsTraced(
    tel: Telemetry,
    subPath: unknown,
    range: { start: number; end?: number } | undefined,
    fileId: string | null,
    run: (span: TelemetrySpan) => Promise<HlsDeliveryResult>,
  ): Promise<HlsDeliveryResult>;
  openHlsByFile(
    fileId: string,
    subPath: string,
    range: { start: number; end?: number } | undefined,
  ): Promise<HlsDeliveryResult>;
  getHlsUrl(
    fileId: string,
    options: { expiresIn?: number; baseUrl?: string },
    ctx: RequestContext,
  ): Promise<HlsUrlResult>;
  signHlsUrl(
    fileId: string,
    options: { expiresIn?: number; baseUrl?: string },
    ctx: RequestContext,
  ): Promise<HlsUrlResult>;
  getHlsInfo(fileId: string, ctx: RequestContext): Promise<HlsInfo>;
  readHlsInfo(fileId: string, ctx: RequestContext): Promise<HlsInfo>;
  serveHls(
    target: HlsTarget & { packageId: string },
    subPath: string,
    range: { start: number; end?: number } | undefined,
    scope: 'private' | 'public',
  ): Promise<HlsDeliveryResult>;
  signUrl(
    assetId: string,
    options: {
      version?: string;
      expiresIn?: number;
      download?: string;
      ip?: string;
      baseUrl?: string;
      disposition?: 'inline' | 'attachment';
    },
    ctx: RequestContext,
  ): Promise<{ url: string; expiresAt: string }>;
  signContentUrl(
    assetId: string,
    options: {
      version?: string;
      expiresIn?: number;
      download?: string;
      ip?: string;
      baseUrl?: string;
      disposition?: 'inline' | 'attachment';
    },
    ctx: RequestContext,
  ): Promise<{ url: string; expiresAt: string }>;
  signProxyUrl(
    assetId: string,
    options: { version?: string; expiresIn?: number; baseUrl?: string },
    ctx: RequestContext,
  ): Promise<{ url: string; expiresAt: string }>;
  mintDownloadTicket(
    assetId: string,
    options: {
      version?: string;
      filename?: string;
      expiresIn?: number;
      baseUrl?: string;
    },
    ctx: RequestContext,
  ): Promise<{ url: string; expiresAt: string }>;
  signDownloadTicket(
    assetId: string,
    options: {
      version?: string;
      filename?: string;
      expiresIn?: number;
      baseUrl?: string;
    },
    ctx: RequestContext,
  ): Promise<{ url: string; expiresAt: string }>;
  revokeUrls(
    assetId: string,
    ctx: RequestContext,
  ): Promise<{ fileId: string; revoked: true }>;
  rotateUrlSalt(
    assetId: string,
    ctx: RequestContext,
  ): Promise<{ fileId: string; revoked: true }>;
  openTextContent(
    claims: ReturnType<typeof verifyDeliveryToken>,
  ): Promise<OpenedContent | null>;
  readDeliveredObject(
    assetId: string,
    version: string,
    salt: string,
    skipSalt?: boolean,
  ): Promise<{
    record: FileRecord;
    objectKey: string;
    total: number;
    contentType: string;
    fileName: string;
  }>;
}
