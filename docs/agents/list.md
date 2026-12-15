# List filters for agents

Use `GET /files` for exact filters. For meaning-based search use `POST /files/semantic-search` (see [search.md](search.md)). `GET /files` has no vector search. `q` is a case-insensitive `LIKE` over `description_short` and `description_long`. Every word must match. `%` and `_` in `q` or `filename` are literal.

Default sort is `created` descending, then `id` descending. Keep `sort`, `order`, and the filters when you pass `nextCursor` back as `cursor`. `limit` defaults to 20 and cannot exceed 100.

`type` accepts `image`, `video`, `document`, `audio`, and `text`. One or many, repeated or comma-separated. `document` means PDF, text, CSV, and Office files. `text` means a text-only asset (`textContent`, no object).

Dates are ISO 8601. `createdFrom=2026-10-01` is the start of that UTC day. `createdTo=2026-10-31` includes that whole day. `createdFrom` after `createdTo` is `LIST_QUERY_INVALID`.

Tags are matched case-insensitively on `filevora_asset_tags`. `tags` is any-of. `tagsAll` is all-of. Scope a tag with `emotion:joyful`, `kind:speech`, or `language:italian`, or set `tagCategory` for every plain tag. Categories: `subject`, `action`, `style`, `purpose`, `emotion`, `kind`, `language`, `custom`. Hosts write tags with `PUT /files/:id/tags`. Gemini descriptions replace only tags they wrote.

Other filters: `mime` (exact, or a prefix ending in `/`), `filename`, `sizeMin`, `sizeMax`, `durationMin`, `durationMax` (milliseconds), `widthMin`, `heightMin`, `status`, `visibility` (`public` or `private`), `preset`, `updatedFrom`, `updatedTo`, `trashed` (`exclude` default, `include`, or `only`), `checksum` (exact 64-char SHA-256 hex; see [dedup.md](dedup.md)). `sort` is `created`, `updated`, `size`, `filename`, or `trashedAt`. `order` is `asc` or `desc`. Trash view: `trashed=only&sort=trashedAt` (see [trash.md](trash.md)).

An absent `parent` returns every file in the tenant, including files inside folders and files whose folder is trashed. `parent=root` is files at the root. A folder id is the files in that folder. The browser read is `GET /folders/contents` ([folders.md](folders.md)).

`tag`, `tags`, `tagsAll`, and `tagCategory` do not require `FILEVORA_GEMINI_API_KEY`. `q`, `descriptionStatus`, and `hasDescription` require the Gemini key, or the response is `DESCRIPTION_NOT_CONFIGURED`. Do not retry the same query unchanged. Hidden assets stay out of the list unless `includeHidden=true`. Trashed assets stay out unless `trashed=include` or `trashed=only`.

Type, date, size, mime, filename, dimensions, duration, visibility, preset, and processing status are SQL filters on the host database. Tag and favorite filters use the same database. Description text filters need `FILEVORA_GEMINI_API_KEY`.

## Examples

Find joyful videos from last month:

`GET /files?type=video&tags=emotion:joyful&createdFrom=2026-10-01&createdTo=2026-10-31`

Find speech audio in Italian:

`GET /files?type=audio&tagsAll=kind:speech&tagsAll=language:italian`

SDK: `client.list({ type: 'video', tags: 'emotion:joyful', createdFrom: '2026-10-01', createdTo: '2026-10-31' })`.

MCP tool `list_files` (experimental) runs this query for the tenant the server is started with (`--tenant` / `FILEVORA_MCP_TENANT`). The diagnostic tool `validate_list_query` only validates a query against the server's configuration and does not query the database.
