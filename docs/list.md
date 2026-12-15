# List and filter assets

`GET /files` is the library list. Its `q` filter uses `LIKE` on the description columns and builds no full-text index. For meaning-based search use `POST /files/semantic-search`, described in [semantic search](search.md).

Omitting `parent` returns every file in the tenant, including files inside folders and files whose folder is trashed. `parent=root` lists files at the root. A folder id lists files in that folder. The browser read of one folder is `GET /folders/contents` ([folders](agents/folders.md)).

The default page is 20 assets, newest first (`sort=created&order=desc`), with `id` as the tiebreaker. `limit` is 1 to 100. `cursor` is opaque. Send it back as `cursor` to read the next page. The same sort and filters must stay on that request.

## Filters

Repeat a parameter or send a comma list.

| Parameter | Meaning |
| --- | --- |
| `type` or `types` | `image`, `video`, `document`, `audio`. `document` is PDF, `text/*` (including CSV), and Office (Word, Excel, PowerPoint). |
| `createdFrom`, `createdTo` | Inclusive creation time. Either end may be omitted. |
| `updatedFrom`, `updatedTo` | Inclusive `updated_at` range. |
| `createdAfter` | Same as `createdFrom`. Kept for older clients. |
| `kind` | Older prefix filter: `image`, `video`, `audio`, `pdf`, `tabular`. |
| `tags` | Any of these tags. |
| `tagsAll` | Every tag must be present. |
| `tagCategory` | Limit `tag`, `tags`, and `tagsAll` to one category: `subject`, `action`, `style`, `purpose`, `emotion`, `kind`, `language`, `custom`. |
| `favorited` | Only assets the current principal has favorited. Stored mode. |
| `includeHidden` | Include assets hidden from the library. Default lists omit them. |
| `type=text` | Text-only assets (`textContent`, no object). |
| `q` | Words that must all appear in `description_short` or `description_long`. Matching is case-insensitive. `%` and `_` are matched as characters. |
| `mime` | Exact type, or a prefix when the value ends in `/` (`audio/`). |
| `filename` | Case-insensitive substring of the original filename. |
| `sizeMin`, `sizeMax` | Byte size, inclusive. |
| `durationMin`, `durationMax` | Milliseconds on a ready video or audio version. |
| `widthMin`, `heightMin` | Pixels on a ready version. |
| `status` | Processing state: `none`, `queued`, `processing`, `ready`, `failed`, `partially_ready`, `retrying`, `quarantined`. `completed` means `ready`. |
| `descriptionStatus` | `pending`, `done`, or `failed`. |
| `hasDescription` | `true` means status `done` and a non-empty long description. |
| `visibility` | `public` or `private`. |
| `preset` | Exact preset name. |
| `trashed` | `exclude` (default), `include`, or `only`. Trash view: `trashed=only` with `sort=trashedAt`. |
| `checksum` | Exact SHA-256 hex (64 characters) on the asset row. Useful with [content dedup](dedup.md). |
| `parent` | Absent: every file in the tenant, including files inside folders and files whose folder is trashed. `root`: files at the root. Otherwise a folder id. |
| `sort`, `order` | `created`, `updated`, `size`, `filename`, `trashedAt` and `asc` or `desc`. |

A tag may name its category: `kind:speech`, `language:italian`, `emotion:joyful`. That wins over `tagCategory`.

Trashed files are omitted unless `trashed=include` or `trashed=only`. See [trash](trash.md).

## Description filters

`tag`, `tags`, `tagsAll`, and `tagCategory` do not need a Gemini key. Hosts can set tags with `PUT /files/:id/tags`. `q`, `descriptionStatus` (`pending`, `done`, `failed`), and `hasDescription` need `FILEVORA_GEMINI_API_KEY`.

A missing key returns `DESCRIPTION_NOT_CONFIGURED`. The filter is not ignored.

Every other filter is a SQL query on the host database.

## Examples

Joyful videos created in October 2026:

```http
GET /files?type=video&tags=joyful&tagCategory=emotion&createdFrom=2026-10-01&createdTo=2026-10-31
```

Speech audio in Italian:

```http
GET /files?type=audio&tagsAll=kind:speech&tagsAll=language:italian
```

```ts
const page = await client.list({
  type: 'audio',
  tagsAll: ['kind:speech', 'language:italian'],
  sort: 'created',
  order: 'desc',
});
```

The browser client method is `createUploadClient().list`. The same query string works through the Next, Express, Fastify, and Hono handlers. On `filevora mcp`, `list_files` (experimental) lists the files of the tenant the server is started with (`--tenant`); `validate_list_query` checks a query and does not open the database.
