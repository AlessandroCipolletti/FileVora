---
name: "Filevora 1.7 Dedup — Step 04: Instant upload and client checksum"
overview: "Owner-only instant upload when checksum and size are known before bytes are sent. Browser client can hash with streamed chunks and no Node built-ins."
todos:
  - id: instant
    content: "createUpload returns deduplicated without a session when instant upload is allowed"
    status: completed
  - id: client
    content: "createUploadClient computeChecksum via chunked hashing, Web Crypto checked on small files"
    status: completed
  - id: tests
    content: "Same owner succeeds; other owner, trash-only, disabled, and wrong size do not"
    status: completed
isProject: true
---

# Step 04 — Instant upload and client checksum

Depends on step 03. A hash is not proof of possession. Instant reuse never crosses owners.

## Server

`dedup.instantUpload` defaults to false (already parsed in step 03).

On `createUpload`, when the client sends `checksum` (64 hex chars) and `bytes` / declared size, and the resolved mode is `share` or `return-existing`:

- If instant upload is **false**: keep today's session. Ignore the chance to skip bytes.
- If **true**: look for a **live** file (`trashed_at` and `deleted_at` null) of the **same owner** in this tenant whose checksum, byte size, and detected MIME match. Declared MIME must equal the stored `detected_mime`. Missing declared MIME does not match.
- Trashed-only content does not match. Another owner's file does not match, even when `scope=tenant`.
- Match + `return-existing`: return that file, no session, no new row. `dedupOutcome: 'returned-existing'`.
- Match + `share`: create the new file row pointing at the content (`attachContent`), reuse versions, no session, no bytes uploaded. Quota counts the new logical bytes. `dedupOutcome: 'shared'`.
- Checksum known, size **different** from the stored content with that checksum: throw `CHECKSUM_MISMATCH`. Do not open a session.
- No match: open a normal session (the checksum is still stored on the session and verified at complete, as today).

Direct upload, URL import, and text files do not gain a hash-only skip. They already have the bytes (or the text) before dedup. Instant upload is only the pre-upload `createUpload` path.

HTTP: `POST /uploads` body accepts `onDuplicate` plus the existing checksum and byte fields. No new route.

Do not add an MCP instant-upload tool.

## Client

`packages/filevora/src/client/upload-client.ts` and its public options type.

`createUploadClient({ computeChecksum: true })` (default false, so existing callers do not hash):

- Hash the `File`/`Blob` in chunks (stream or `slice`). Do not import `node:crypto` or any Node built-in. `packages/filevora/test/foundations.test.ts` bundles `src/client` and must stay green.
- Implement incremental SHA-256 in the client module. On small blobs, tests compare it to `crypto.subtle.digest`.
- Report hash progress through the existing progress callback if one exists; do not break callers that omit it.
- Send the hex digest and size on `createUpload` with the caller's `onDuplicate` when they set it. Do not force `onDuplicate` when the caller did not ask.
- Document in a short comment that large files spend CPU on the main thread unless the host moves this off-thread. The docs step writes the user-facing note.

React helpers pass the option through if they wrap `createUploadClient`. Do not add a widget.

## Tests

`packages/filevora/test/dedup-instant.test.ts`:

- Same owner, live file, instant on, matching checksum, size, and MIME: response is `deduplicated`, no upload session row.
- Other owner: no instant hit; a session is created (or the call continues). The other file id is not returned.
- Trashed-only match: no instant hit.
- `instantUpload: false`: session is created even when the hash matches.
- Wrong size, right hash: `CHECKSUM_MISMATCH`.

`packages/filevora/test/dedup-client-checksum.test.ts`:

- Chunked hash matches `crypto.subtle` for a multi-chunk blob.
- Esbuild bundle of the client (the existing foundations browser check, or a focused extra assert) contains no `node:` imports.

## Done when

- Instant upload cannot be used to read another owner's file.
- Client hashing is opt-in and browser-safe.
- Server tests pass without a browser.
