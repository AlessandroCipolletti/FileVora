import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { ResolvedConfig } from '../config/load.js';
import { fail } from '../errors/error.js';
import { sha256 } from '../ids.js';
import { redactString } from '../redact.js';
import {
  type AttrInput,
  currentTelemetry,
  type Telemetry,
  type TelemetrySpan,
} from '../telemetry/index.js';
import type {
  AbortMultipartInput,
  CompleteMultipartInput,
  MultipartInit,
  MultipartUpload,
  ObjectMetadata,
  PutObjectInput,
  PutUploadPartInput,
  SignDownloadInput,
  SignedUrl,
  SignPartInput,
  StorageBatchDeleteResult,
  StorageCapabilities,
  StorageDriver,
  StoredObject,
} from '../types/index.js';
import {
  deleteFailure,
  deleteOneByOne,
  runPool,
  uniqueKeys,
} from './batch-delete.js';

type S3Settings = ResolvedConfig['storage']['s3'];

/** S3 DeleteObjects accepts at most 1000 keys per request. */
const DELETE_BATCH = 1000;
/** Concurrent DeleteObjects requests. */
const DELETE_BATCH_CONCURRENCY = 4;
/** Concurrent single deletes when a gateway lacks DeleteObjects. */
const DELETE_SINGLE_CONCURRENCY = 8;

export function createS3Storage(settings: S3Settings): StorageDriver {
  const client = new S3Client({
    region: settings.region,
    endpoint: settings.endpoint,
    forcePathStyle: settings.forcePathStyle,
    credentials: settings.accessKeyId
      ? {
          accessKeyId: settings.accessKeyId,
          secretAccessKey: settings.secretAccessKey ?? '',
          ...(settings.sessionToken
            ? { sessionToken: settings.sessionToken }
            : {}),
        }
      : undefined,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  const bucket = settings.bucket;
  return traceStorage(s3Driver(client, bucket));
}

/** The S3 driver defines every optional network method. */
type S3Driver = StorageDriver &
  Required<
    Pick<
      StorageDriver,
      | 'deleteObjects'
      | 'createMultipartUpload'
      | 'putUploadPart'
      | 'completeMultipartUpload'
      | 'abortMultipartUpload'
    >
  >;

type StorageOperation =
  | 'put'
  | 'get'
  | 'get_range'
  | 'head'
  | 'delete'
  | 'delete_batch'
  | 'list'
  | 'multipart_create'
  | 'multipart_part'
  | 'multipart_complete'
  | 'multipart_abort';

function storageStep<T>(
  tel: Telemetry,
  op: StorageOperation,
  attrs: AttrInput,
  fn: () => Promise<T>,
  after?: (span: TelemetrySpan, result: T) => void,
): Promise<T> {
  return tel.step(
    's3',
    `filevora.storage.${op}`,
    () => ({ 'filevora.storage.operation': op, ...attrs }),
    after
      ? async (span) => {
          const result = await fn();
          if (span.recording) after(span, result);
          return result;
        }
      : fn,
    { kind: 'client' },
  );
}

const setBytes = (span: TelemetrySpan, stored: StoredObject) =>
  span.set({ 'filevora.bytes': stored.bytes });
const setCount = (span: TelemetrySpan, found: readonly unknown[]) =>
  span.set({ 'filevora.count': found.length });

/**
 * Telemetry (ADR 0037, D5): one CLIENT span `filevora.storage.<op>` per
 * network call of the S3 driver, wherever it was created. Keys, prefixes,
 * the bucket, the endpoint, and presigned URLs are never recorded; errors
 * record only their code. Presigners are local and get no span. A driver
 * method that returns "missing" (`headObject` → `null`) is a success. Custom
 * `StorageDriver`s passed by the host are not instrumented. With telemetry
 * off (or outside any Filevora span) each call checks `currentTelemetry()`
 * and goes straight to the driver: no closure, no attribute object.
 */
function traceStorage(driver: S3Driver): StorageDriver {
  return {
    ...driver,
    putObject: (input) => {
      const tel = currentTelemetry();
      if (!tel.active) return driver.putObject(input);
      return storageStep(
        tel,
        'put',
        {},
        () => driver.putObject(input),
        setBytes,
      );
    },
    // The span ends when the SDK resolves the response (headers received,
    // body stream available): time to first byte, not the transfer (master
    // plan: never wrap or tee a response stream). The stream is returned
    // untouched; reading it happens after the span ended.
    getObject: (key) => {
      const tel = currentTelemetry();
      if (!tel.active) return driver.getObject(key);
      return storageStep(tel, 'get', {}, () => driver.getObject(key));
    },
    getObjectRange: (key, start, end) => {
      const tel = currentTelemetry();
      if (!tel.active) return driver.getObjectRange(key, start, end);
      return storageStep(
        tel,
        'get_range',
        { 'filevora.bytes': end - start + 1 },
        () => driver.getObjectRange(key, start, end),
      );
    },
    headObject: (key) => {
      const tel = currentTelemetry();
      if (!tel.active) return driver.headObject(key);
      return storageStep(tel, 'head', {}, () => driver.headObject(key));
    },
    deleteObject: (key) => {
      const tel = currentTelemetry();
      if (!tel.active) return driver.deleteObject(key);
      return storageStep(tel, 'delete', {}, () => driver.deleteObject(key));
    },
    // One span for the whole call (every DeleteObjects batch and the
    // single-delete fallback go through the SDK client directly, so no nested
    // Filevora storage spans exist). Per-key failures are returned, not
    // thrown, so the span is a success.
    deleteObjects: (keys) => {
      const tel = currentTelemetry();
      if (!tel.active) return driver.deleteObjects(keys);
      return storageStep(
        tel,
        'delete_batch',
        { 'filevora.count': keys.length },
        () => driver.deleteObjects(keys),
      );
    },
    list: (prefix) => {
      const tel = currentTelemetry();
      if (!tel.active) return driver.list(prefix);
      return storageStep(tel, 'list', {}, () => driver.list(prefix), setCount);
    },
    createMultipartUpload: (input) => {
      const tel = currentTelemetry();
      if (!tel.active) return driver.createMultipartUpload(input);
      return storageStep(tel, 'multipart_create', {}, () =>
        driver.createMultipartUpload(input),
      );
    },
    putUploadPart: (input) => {
      const tel = currentTelemetry();
      if (!tel.active) return driver.putUploadPart(input);
      return storageStep(
        tel,
        'multipart_part',
        { 'filevora.bytes': input.body.byteLength },
        () => driver.putUploadPart(input),
      );
    },
    completeMultipartUpload: (input) => {
      const tel = currentTelemetry();
      if (!tel.active) return driver.completeMultipartUpload(input);
      return storageStep(
        tel,
        'multipart_complete',
        { 'filevora.count': input.parts.length },
        () => driver.completeMultipartUpload(input),
        setBytes,
      );
    },
    abortMultipartUpload: (input) => {
      const tel = currentTelemetry();
      if (!tel.active) return driver.abortMultipartUpload(input);
      return storageStep(tel, 'multipart_abort', {}, () =>
        driver.abortMultipartUpload(input),
      );
    },
  };
}

function s3Driver(client: S3Client, bucket: string): S3Driver {
  return {
    capabilities(): StorageCapabilities {
      return {
        driver: 's3',
        multipart: true,
        presignedUpload: true,
        presignedDownload: true,
        rangeReads: true,
      };
    },
    async putObject(input: PutObjectInput): Promise<StoredObject> {
      const body =
        input.body instanceof Uint8Array
          ? input.body
          : await collect(input.body);
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: input.key,
          Body: body,
          ContentType: input.contentType,
        }),
      );
      return {
        key: input.key,
        bytes: body.byteLength,
        etag: sha256(body),
        checksum: sha256(body),
      };
    },
    async getObject(key: string): Promise<ReadableStream<Uint8Array>> {
      const result = await client.send(
        new GetObjectCommand({ Bucket: bucket, Key: key }),
      );
      if (!result.Body) throw fail('STORAGE_UNAVAILABLE');
      return result.Body.transformToWebStream() as ReadableStream<Uint8Array>;
    },
    async headObject(key: string): Promise<ObjectMetadata | null> {
      try {
        const result = await client.send(
          new HeadObjectCommand({ Bucket: bucket, Key: key }),
        );
        return {
          key,
          bytes: result.ContentLength ?? 0,
          etag: result.ETag ?? null,
          contentType: result.ContentType ?? null,
        };
      } catch (error) {
        if (statusOf(error) === 404) return null;
        throw fail('STORAGE_UNAVAILABLE', {
          message: 'Could not read the object head.',
        });
      }
    },
    async deleteObject(key: string): Promise<void> {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
    async deleteObjects(keys: string[]): Promise<StorageBatchDeleteResult> {
      const unique = uniqueKeys(keys);
      const batches: string[][] = [];
      for (let index = 0; index < unique.length; index += DELETE_BATCH) {
        batches.push(unique.slice(index, index + DELETE_BATCH));
      }
      const result: StorageBatchDeleteResult = { deleted: 0, errors: [] };
      const removeOne = async (key: string) => {
        await client.send(
          new DeleteObjectCommand({ Bucket: bucket, Key: key }),
        );
      };
      await runPool(batches, DELETE_BATCH_CONCURRENCY, async (batch) => {
        try {
          // DeleteObjects is checksum-required; with
          // requestChecksumCalculation WHEN_REQUIRED the SDK still adds it.
          const response = await client.send(
            new DeleteObjectsCommand({
              Bucket: bucket,
              Delete: {
                Objects: batch.map((Key) => ({ Key })),
                Quiet: true,
              },
            }),
          );
          const failed = (response.Errors ?? []).map((error) => ({
            key: error.Key ?? '',
            code: error.Code ?? 'STORAGE_UNAVAILABLE',
            message: redactString(
              error.Message ?? 'The object could not be deleted.',
            ),
          }));
          result.errors.push(...failed);
          result.deleted += batch.length - failed.length;
        } catch (error) {
          if (isNotImplemented(error)) {
            const single = await deleteOneByOne(
              removeOne,
              batch,
              DELETE_SINGLE_CONCURRENCY,
            );
            result.deleted += single.deleted;
            result.errors.push(...single.errors);
            return;
          }
          const failure = deleteFailure(error);
          result.errors.push(...batch.map((key) => ({ key, ...failure })));
        }
      });
      return result;
    },
    async createMultipartUpload(
      input: MultipartInit,
    ): Promise<MultipartUpload> {
      const result = await client.send(
        new CreateMultipartUploadCommand({
          Bucket: bucket,
          Key: input.key,
          ContentType: input.contentType,
        }),
      );
      if (!result.UploadId)
        throw fail('STORAGE_UNAVAILABLE', {
          message: 'S3 did not return an upload id.',
        });
      return { key: input.key, uploadId: result.UploadId };
    },
    async signPutObject(input: {
      key: string;
      contentType: string;
      contentLength: number;
      expiresInSeconds: number;
    }): Promise<SignedUrl> {
      const url = await getSignedUrl(
        client,
        new PutObjectCommand({
          Bucket: bucket,
          Key: input.key,
          ContentType: input.contentType,
          ContentLength: input.contentLength,
        }),
        { expiresIn: input.expiresInSeconds },
      );
      return {
        url,
        headers: { 'content-type': input.contentType },
        expiresAt: new Date(
          Date.now() + input.expiresInSeconds * 1000,
        ).toISOString(),
      };
    },
    async signUploadPart(input: SignPartInput): Promise<SignedUrl> {
      const url = await getSignedUrl(
        client,
        new UploadPartCommand({
          Bucket: bucket,
          Key: input.key,
          UploadId: input.uploadId,
          PartNumber: input.partNumber,
        }),
        { expiresIn: input.expiresInSeconds },
      );
      return {
        url,
        headers: {},
        expiresAt: new Date(
          Date.now() + input.expiresInSeconds * 1000,
        ).toISOString(),
      };
    },
    async putUploadPart(input: PutUploadPartInput): Promise<{ etag: string }> {
      const body =
        input.body instanceof Uint8Array
          ? input.body
          : new Uint8Array(input.body);
      const result = await client.send(
        new UploadPartCommand({
          Bucket: bucket,
          Key: input.key,
          UploadId: input.uploadId,
          PartNumber: input.partNumber,
          Body: body,
        }),
      );
      if (!result.ETag) {
        throw fail('STORAGE_UNAVAILABLE', {
          message: 'S3 did not return a part etag.',
        });
      }
      return { etag: result.ETag };
    },
    async completeMultipartUpload(
      input: CompleteMultipartInput,
    ): Promise<StoredObject> {
      await client.send(
        new CompleteMultipartUploadCommand({
          Bucket: bucket,
          Key: input.key,
          UploadId: input.uploadId,
          MultipartUpload: {
            Parts: input.parts.map((part) => ({
              PartNumber: part.partNumber,
              ETag: part.etag,
            })),
          },
        }),
      );
      const head = await client.send(
        new HeadObjectCommand({ Bucket: bucket, Key: input.key }),
      );
      return {
        key: input.key,
        bytes: head.ContentLength ?? 0,
        etag: head.ETag ?? '',
        checksum: null,
      };
    },
    async abortMultipartUpload(input: AbortMultipartInput): Promise<void> {
      await client.send(
        new AbortMultipartUploadCommand({
          Bucket: bucket,
          Key: input.key,
          UploadId: input.uploadId,
        }),
      );
    },
    async signDownload(input: SignDownloadInput): Promise<SignedUrl> {
      const url = await getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket: bucket,
          Key: input.key,
          ResponseContentType: input.contentType,
          ...(input.fileName
            ? {
                ResponseContentDisposition: `attachment; filename="${input.fileName}"`,
              }
            : {}),
        }),
        { expiresIn: input.expiresInSeconds },
      );
      return {
        url,
        headers: {},
        expiresAt: new Date(
          Date.now() + input.expiresInSeconds * 1000,
        ).toISOString(),
      };
    },
    async getObjectRange(
      key: string,
      start: number,
      end: number,
    ): Promise<Uint8Array> {
      const result = await client.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          Range: `bytes=${start}-${end}`,
        }),
      );
      if (!result.Body) throw fail('STORAGE_UNAVAILABLE');
      return result.Body.transformToByteArray();
    },
    async list(
      prefix: string,
    ): Promise<
      Array<{ key: string; bytes: number; modifiedAt: string | null }>
    > {
      const found: Array<{
        key: string;
        bytes: number;
        modifiedAt: string | null;
      }> = [];
      let token: string | undefined;
      do {
        const result = await client.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            ...(prefix ? { Prefix: prefix } : {}),
            ContinuationToken: token,
          }),
        );
        for (const item of result.Contents ?? []) {
          if (!item.Key || !item.Key.startsWith(prefix)) continue;
          found.push({
            key: item.Key,
            bytes: item.Size ?? 0,
            modifiedAt: item.LastModified?.toISOString() ?? null,
          });
        }
        token = result.IsTruncated ? result.NextContinuationToken : undefined;
      } while (token);
      return found;
    },
    async close(): Promise<void> {
      client.destroy();
    },
  };
}

async function collect(body: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

/** S3-compatible gateways without DeleteObjects answer 501 NotImplemented. */
function isNotImplemented(error: unknown): boolean {
  if (statusOf(error) === 501) return true;
  if (!error || typeof error !== 'object') return false;
  const named = error as { name?: unknown; Code?: unknown };
  return named.name === 'NotImplemented' || named.Code === 'NotImplemented';
}

function statusOf(error: unknown): number | undefined {
  if (error && typeof error === 'object' && '$metadata' in error) {
    const metadata = (error as { $metadata?: { httpStatusCode?: number } })
      .$metadata;
    return metadata?.httpStatusCode;
  }
  return undefined;
}
