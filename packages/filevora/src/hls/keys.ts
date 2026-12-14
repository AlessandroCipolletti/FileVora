/**
 * Object keys of an HLS package:
 * `{tenantPath}/{fileId}_hls/{packageId}/{subPath}`. The `{fileId}_` prefix is
 * shared with every other object of the file, so purge removes packages too.
 *
 * @experimental HLS output (ADR 0030).
 */
import { fail } from '../errors/error.js';
import { assertContentId, createId, tenantPath } from '../ids.js';

/** Version name of the HLS package row. */
export const HLS_VERSION_NAME = 'hls';
/** Content type of master and media playlists. */
export const HLS_MIME = 'application/vnd.apple.mpegurl';

/**
 * Every path a package may contain, relative to the package prefix:
 * `master.m3u8`, and per rendition (`360p`, ..., or `audio`) `index.m3u8`,
 * `init[_n].mp4`, `seg_NNNNN.m4s` or `seg_NNNNN.ts`. Delivery serves nothing else.
 */
export const HLS_SUBPATH_RE =
  /^(?:master\.m3u8|(?:\d{2,4}p|audio)\/(?:index\.m3u8|init(?:_\d{1,2})?\.mp4|seg_\d{5}\.(?:m4s|ts)))$/;

const PACKAGE_ID_RE = /^[A-Za-z0-9_-]+$/;

function assertSegment(value: string, label: string): void {
  if (!value || value.includes('/') || value === '.' || value === '..') {
    throw fail('INVALID_RECIPE', {
      message: `The HLS ${label} is not a valid path segment.`,
    });
  }
}

function assertPackageId(packageId: string): void {
  if (!PACKAGE_ID_RE.test(packageId)) {
    throw fail('INVALID_RECIPE', {
      message: 'The HLS package id is not valid.',
    });
  }
}

/** `{tenantPath}/{fileId}_hls/`: every package of one file. */
export function hlsFilePrefix(tenantId: string, fileId: string): string {
  assertSegment(fileId, 'file id');
  return `${tenantPath(tenantId)}/${fileId}_hls/`;
}

/**
 * `{tenantPath}/c/{contentId}/hls/{packageId}/`: one shared HLS package.
 * File packages stay on {@link hlsPackagePrefix}.
 */
export function contentHlsPackagePrefix(
  tenantId: string,
  contentId: string,
  packageId: string,
): string {
  assertContentId(contentId);
  assertPackageId(packageId);
  return `${tenantPath(tenantId)}/c/${contentId}/hls/${packageId}/`;
}

/** `{tenantPath}/{fileId}_hls/{packageId}/`: one package. */
export function hlsPackagePrefix(
  tenantId: string,
  fileId: string,
  packageId: string,
): string {
  assertPackageId(packageId);
  return `${hlsFilePrefix(tenantId, fileId)}${packageId}/`;
}

/** Key of one package object. `subPath` must match {@link HLS_SUBPATH_RE}. */
export function hlsObjectKey(
  tenantId: string,
  fileId: string,
  packageId: string,
  subPath: string,
): string {
  if (!HLS_SUBPATH_RE.test(subPath)) {
    throw fail('INVALID_RECIPE', {
      message: 'The HLS package path is not allowed.',
    });
  }
  return `${hlsPackagePrefix(tenantId, fileId, packageId)}${subPath}`;
}

/** A fresh package id (`hlp_` + base64url). Every publish writes a new one. */
export function newPackageId(): string {
  const id = createId('hlp');
  assertPackageId(id);
  return id;
}

/** Content type for a package object, by file name. */
export function hlsContentType(name: string): string {
  if (name.endsWith('.m3u8')) return HLS_MIME;
  if (name.endsWith('.m4s')) return 'video/iso.segment';
  if (name.endsWith('.ts')) return 'video/mp2t';
  if (name.endsWith('.mp4')) return 'video/mp4';
  return 'application/octet-stream';
}
