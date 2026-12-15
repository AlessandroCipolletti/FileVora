# DEDUP_NOT_ALLOWED

The upload policy forbids the resolved dedup mode.

Category: `config`. HTTP 403. Retryable: false.

The effective mode after `policy.dedup`, request `onDuplicate`, and `dedup.mode` is listed in `policy.dedupForbid`, or otherwise rejected by policy.

- config: Change `dedup.mode`, the request `onDuplicate`, or `UploadPolicy.dedup` / `dedupForbid` so the resolved mode is allowed.

See [docs/dedup.md](../dedup.md) and [docs/agents/dedup.md](../agents/dedup.md).