import type { FileRecord } from '../types/index.js';
import type { Placeholder } from '../placeholders/types.js';
import type { RequestContext } from './request-context.js';

export interface HostAccept {
  acceptOriginal(
    fileId: string,
    key: string,
    mime: string,
    bytes: number,
    body?: Uint8Array,
  ): Promise<boolean>;
  quarantine(
    fileId: string,
    key: string,
    code: 'MALWARE_DETECTED' | 'MALWARE_SCAN_FAILED',
  ): Promise<void>;
  runVerifiedUploadPlaceholder(
    fileId: string,
    inline: {
      detectedMime: string;
      bytes: number;
      originalKey: string;
    },
  ): Promise<Placeholder | null | undefined>;
  readFileAfterVerifiedUpload(
    fileId: string,
    ctx: RequestContext,
    inline?: {
      detectedMime: string;
      bytes: number;
      originalKey: string;
    },
  ): Promise<FileRecord>;
}
