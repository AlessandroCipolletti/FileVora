# ADR 0020: Description trigger and description progress

## Status

Accepted. Extends [ADR 0017](0017-processing-progress-channel.md). It changes when the progress stream closes for an asset that asked for a description. It does not change any existing field.

## Problem

An asset can ask for a Gemini description (`describe: true`, or `FILEVORA_DESCRIBE_ASSETS`). Two things went wrong.

1. Some processing paths never started it. A custom preset that published a version named `optimized` skipped the trigger, because that branch relied on a hook the named-preset publisher does not pass. A transform that replaced an original never asked for one. A recipe only triggered through the same hook. The asset then stayed `pending` for ever, with no job and no error.
2. A host could not see the description. Progress snapshots, SSE, and webhooks described processing only, so the host had to poll `GET /files/:id`.

## Constraints

The description is slow, optional, and can fail for reasons that have nothing to do with the asset. It must never turn a ready asset into a failed one. Progress events and webhooks are consumed by hosts that were written before this field existed. The provider error text can contain a key, a project, or a quota, so it must not travel in progress events or webhooks.

## Options

1. Keep the per-path hooks and add the missing ones.
2. One idempotent trigger, called when a job finishes in every path. The existing early trigger (when `optimized` is ready) stays, so the description does not wait for slow encodes.
3. Report description state as new values of `state` or `terminal`.

## Decision

Option 2 for the trigger and a separate field for progress.

Trigger: `enqueueAssetDescription` is safe to call any number of times. It does nothing unless the asset asked for a description, does nothing when the description is `done` or `failed`, and does nothing when a description job for that asset is already queued or running. In sync mode an in-process guard stops a second run from calling Gemini while the first is in flight. A description problem is swallowed at the call site, so it cannot fail or change the processing job.

Progress: snapshots and webhook bodies get an optional `description` object, `{ status, terminal, errorCode? }`.

- It exists only when the asset asked for a description. Other assets keep the exact snapshot they had.
- `status` is the stored status (`pending`, `done`, `failed`). `pending` covers queued and running.
- `terminal` is true when the status is `done` or `failed`, and also when the asset's processing ended in `failed`, `quarantined`, or `deleted`, because no description job can start after that.
- `errorCode` is the constant `DESCRIPTION_FAILED` and appears only when the status is `failed`. `description.error` on the asset record is the catalog message for that failure, never the provider text.
- `state` and `terminal` keep their meaning: processing only.

SSE: for an asset with a `description` that is not terminal, the stream stays open after processing is terminal and closes when `description.terminal` is true. Assets without a description close exactly as before. A description that was never queued must not hold a connection open, so the stream closes after `descriptionTimeoutMs` (default 10 minutes) with the last snapshot sent. The JSON `Accept` form is unaffected.

Webhooks: `description.completed` and `description.failed`, with the same signed body shape as the other events, sent once when the description reaches `done` or `failed`. Only assets that asked for a description send them. Existing events are unchanged. A description can finish before `processing.completed` arrives, because the early trigger starts it as soon as `optimized` is ready. Hosts read the `description` field, not the event order.

## Rejected alternatives

Reporting description state through `state` or `terminal` would make a failed description look like a failed asset and would break every host that stops reading at the first terminal event. Putting the provider message in the event leaks provider detail. Adding the missing hooks one by one repeats the bug the next time a path is added.

## Security and reliability

The progress and webhook bodies carry a constant code only. `description.error` stores the catalog message, not the provider reply. The status becomes `done` only after tags are written and the embedding attempt has finished, so a reader that sees `done` also finds the tags. The safety scan is untouched: an asset the scanner rejects is quarantined before any description can read its bytes, and a test asserts that Gemini is never called for it.

## Tests

`packages/filevora/test/description-trigger.test.ts` runs every trigger path in sync and queue mode with a stubbed Gemini: default and custom presets (with and without `optimized`), a document that needs no processing, merge, split, a replacing transform, a recipe, a failing Gemini, double triggers, a retrigger, and a scanner rejection. It also covers the snapshot, SSE (open until terminal, failed, no description, cannot run), and the two webhook events.
