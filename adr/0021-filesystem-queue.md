# ADR 0021: Filesystem queue when Redis is unset

## Status

Accepted. Extends [ADR 0003](0003-sqlite-queue.md). The metadata database stays the asset registry. This decision is only about the processing queue.

## Problem

A single Node host can run uploads and a worker without Redis. The TypeScript package required BullMQ for every non-sync job, so `filevora worker` failed closed when `REDIS_URL` was unset. The PHP port already falls back to JSON files under the storage root.

## Constraints

When Redis is configured, existing BullMQ workers, tests, and job ids stay as they are. Asset ids are not a registry in Redis or in the queue files. Two workers on one machine must not run the same job. Progress and the FFmpeg pid have to be readable from the HTTP process while the worker runs.

## Decision

`REDIS_URL`, `FILES_REDIS_URL`, or `queue.redisUrl` selects BullMQ. Otherwise jobs are `{storageRoot}/.filevora/jobs/{id}.json`. Claiming a job renames the file, which is atomic on one filesystem. Live progress is `{storageRoot}/.filevora/progress/{fileId}.json`. The FFmpeg pid is `{storageRoot}/.filevora/runner/{jobId}.pid`. `cancelJob` sends `SIGTERM` to that pid. A describe job left `processing` for 15 minutes can be claimed again. Retention runs on the worker interval inside the filesystem loop, because BullMQ's job scheduler is Redis-only.

`queue.driver` stays `bullmq` in the resolved config so existing manifests keep the same key. The driver in use is whichever backend the Redis URL selects.

## Rejected alternatives

A SQLite table for jobs would couple the queue to the metadata connection and would not match the PHP layout. Always requiring Redis keeps the previous failure mode for a single-host install.

## Security and reliability

Queue files sit next to object storage and are not a second source of asset truth. The claim is at-least-once. Do not point two machines at the same filesystem queue. Shared workers use Redis.
