import { z } from 'zod';

export const byteString = z
  .string()
  .regex(/^\d+$/)
  .transform((value) => Number(value));
export const fractionString = z
  .string()
  .regex(/^(?:\d+\.?\d*|\.\d+)$/)
  .transform((value) => Number(value));
export const boolString = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

/** Invalid `smartCrop.ratioSet` / `FILEVORA_SMART_CROP_RATIO_SET`. Names both sets. */
export const SMART_CROP_RATIO_MESSAGE =
  'Smart crop ratio set must be 16:9 or 4:3.';

export const smartCropRatioSet = z.enum(['16:9', '4:3'], {
  errorMap: () => ({ message: SMART_CROP_RATIO_MESSAGE }),
});

/** @experimental MCP scopes (ADR 0038), in their canonical order. */
export const MCP_SCOPES = ['read', 'write', 'delivery'] as const;

/** Longest accepted MCP tenant, principal, or owner id. */
export const MCP_IDENTIFIER_MAX = 256;
/** Control characters are never accepted in an MCP identity value. */
// eslint-disable-next-line no-control-regex
export const MCP_IDENTIFIER_FORBIDDEN = /[\u0000-\u001f\u007f]/;

export const mcpIdentifier = z
  .string()
  .min(1)
  .max(MCP_IDENTIFIER_MAX)
  .refine((value) => !MCP_IDENTIFIER_FORBIDDEN.test(value), {
    message: 'must not contain control characters',
  });

export const DEFAULT_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/webm',
  'audio/ogg',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
] as const;
