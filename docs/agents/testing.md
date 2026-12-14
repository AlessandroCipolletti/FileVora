# Writing tests on top of Filevora

Import the helpers from `filevora/testing`. They are for tests of application code and of Filevora itself. They are not a production queue.

```ts
import {
  assertProgress,
  createTestFiles,
  sampleMp4,
  samplePdf,
  samplePng,
  uploadBytes,
  signTestDeliveryUrl,
} from 'filevora/testing';

const harness = await createTestFiles();
try {
  const image = await uploadBytes(harness, samplePng(), 'dot.png', 'image/png');
  await assertProgress(harness, image.id, {
    state: 'ready',
    terminal: true,
    versions: ['_original', 'thumbnail', 'optimized', 'hd'],
  });
} finally {
  await harness.close();
}
```

`createTestFiles()` is async. It opens a temporary SQLite file and an in-process S3 emulator, and sets `processing.mode` to `sync` (`env: "test"`). Upload and transform jobs finish in-process before `completeUpload` or `transform` returns, so no Docker, MinIO, or running Redis server is required for local evaluation or unit tests. The job id is `inline_${fileId}`. Call `close()` when the test ends. **For local evaluation and tests only — never for production.** The decision is in [ADR 0025](../../adr/0025-zero-infrastructure-evaluation.md).

`processing.mode: "inline"` is a different setting. It still queues on BullMQ and only stops the SDK from spawning a worker. Use `sync` when a test must not start Redis. `sync` is rejected unless `env` is `test`.

## Fixtures

- `samplePng()` returns a 1×1 PNG. The image preset still writes thumbnail, optimized, and HD WebP versions.
- `samplePdf()` returns a two-page PDF. PDFs are not sent through the encode preset, so the asset stays `processingState: "none"` with an `_original` version.
- `sampleMp4()` asks the local `ffmpeg` binary for a one-second H.264 clip. It throws if `ffmpeg` is missing. Generating the bytes does not use Redis. Uploading that clip through `createTestFiles` encodes it in process. Progress samples are written only when `REDIS_URL` is already set; otherwise they are skipped.

## Assertions

`assertProgress(harness, fileId, expected)` reads `processingSnapshot` with a test base URL. That is the same payload as the terminal SSE event, including version URLs when the asset is ready. Pass the version names you expect (`_original`, `thumbnail`, and so on).

`uploadBytes` performs one chunked upload as `harness.principal` (`user-test` / `tenant-test`).

Pass `createTestFiles({ database: { url: 'sqlite://./local.sqlite' } })` to keep the SQLite file after `close()`. Otherwise the helper deletes the temporary directory it created.

For a copy-pasteable 60-second evaluation snippet, see [Quickstart](../quickstart.md#try-it-in-60-seconds-no-docker).

Do not start `redis-memory-server` or a worker in these tests. A test that must exercise BullMQ should keep using `runWorker` and `REDIS_URL`, not this export.

## Telemetry (experimental)

`captureTelemetry()` records Filevora's OpenTelemetry spans and metrics in memory, so a host test can assert its own integration. Pass its providers to `createTestFiles({ telemetry: { tracerProvider: tel.tracerProvider, meterProvider: tel.meterProvider } })`, read `tel.spanNames()` and `await tel.metrics()`, and call `await tel.stop()` in `finally`. It needs `@opentelemetry/api`, `@opentelemetry/sdk-trace` (or SDK 2.x `@opentelemetry/sdk-trace-base`), `@opentelemetry/sdk-metrics`, and `@opentelemetry/context-async-hooks` as dev dependencies of the test project; in a monorepo pass `resolveFrom: import.meta.url`. Full example: [docs/observability.md](../observability.md#capturetelemetry-in-your-tests).

## Recipes

`pnpm run recipes` runs each example in its own process. It reads `REDIS_URL` and needs Redis to answer there before the first recipe starts, even for examples that otherwise run in-process. Without Redis the command exits before any recipe runs, and the message names `pnpm services:up` and `pnpm test:docker`. `distributed-postgres` is skipped unless Postgres, S3, and Redis are all configured. A failed recipe reports its exit code, its signal, or a timeout, followed by the last lines of its stderr.
