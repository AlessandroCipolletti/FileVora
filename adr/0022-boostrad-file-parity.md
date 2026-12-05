# Host file features for product apps

Filevora stays a file engine. Product fields that are not bytes, versions, or delivery live as host attributes, tags, favorites, or a library-hidden flag.

- `attrs` are string keys on the asset. Keys starting with `filevora` stay internal.
- Manual tags use origin `manual`. Gemini descriptions replace only Gemini tags.
- Text assets store `text_content` and do not enqueue an encode job.
- Favorites are rows of `(tenant, principal, asset)`. `library_hidden` is one flag on the asset, not per project.
- `media-library` copies the Boostrad HD/STD/SD ladder. `web-optimized` remains available.
- Delivery URL maps may be cached in Redis under `filevora:delivery:`. Proxy URLs and download tickets are HMAC `/content` tokens with an explicit disposition.
- Remote import accepts host attrs. YouTube and adaptive playlists are resolved by the host before import.

Twelve Labs is not part of this change. Descriptions stay on Gemini.
