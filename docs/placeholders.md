# Placeholders

Filevora 1.9 adds optional `placeholder` metadata on file records: ThumbHash (default), optional BlurHash, dominant color, and display dimensions. Values appear only on authorized metadata surfaces ([ADR 0041](../adr/0041-image-video-placeholders.md), [security](security.md)). Agent short form: [docs/agents/placeholders.md](agents/placeholders.md).

## Defaults

| Option | Env | Default |
| --- | --- | --- |
| `placeholders.enabled` | `FILEVORA_PLACEHOLDERS_ENABLED` | `true` |
| `placeholders.formats` | `FILEVORA_PLACEHOLDER_FORMATS` | `thumbhash` (comma list: `thumbhash`, `blurhash`, or empty) |
| `placeholders.dominantColor` | `FILEVORA_PLACEHOLDER_DOMINANT_COLOR` | `true` |
| `placeholders.palette` | `FILEVORA_PLACEHOLDER_PALETTE` | `false` |
| `placeholders.pdf` | `FILEVORA_PLACEHOLDER_PDF` | `existing` (`off` \| `existing` \| `render`) |
| `placeholders.inlineMaxBytes` | `FILEVORA_PLACEHOLDER_INLINE_MAX_BYTES` | `5242880` (`0` = always worker) |

Computation runs as the **first processing step** before heavy encodes. Images at or below `inlineMaxBytes` may compute synchronously at upload verification; failures leave `placeholder` null and never fail the upload. Storage is `placeholder_json` on the content row (dedup shares one payload). Audio, plain text, and other kinds without a cheap raster get `placeholder: null`.

## API and events

`FileRecord.placeholder?: Placeholder | null` on `get`, `list`, `getMany`, semantic search hits, processing progress (SSE/JSON), webhooks, and the event log. Webhook and progress payloads follow the same shape as API records. MCP list/get projections include colors and dimensions; hash strings may be omitted. See [events reference](reference/events.md).

Backfill: `filevora placeholders backfill [--tenant <id>] [--kind image,video,pdf] [--dry-run]`, `files.reprocessFile(id, { placeholdersOnly: true })`, and the doctor `placeholders` check.

## Observability (experimental)

OpenTelemetry records span `filevora.processing.placeholder` and histograms `filevora.placeholder.duration` and `filevora.processing.step.duration` with `filevora.processing.step="placeholder"`. Only `filevora.outcome` is a metric attribute — never ThumbHash, BlurHash, or color hex values. See [observability](observability.md) and [telemetry reference](reference/telemetry.md).

## Browser helpers

Import decoders from a dedicated subpath so the upload client bundle stays small:

```ts
import {
  placeholderStyle,
  placeholderToDataURL,
} from 'filevora/client/placeholders';
```

`placeholderStyle(placeholder)` returns `{ backgroundColor, aspectRatio }` from dominant color. `placeholderToDataURL(placeholder, { format?, width? })` returns a PNG `data:` URL.

## React

```tsx
import { useState } from 'react';
import { usePlaceholder } from 'filevora/react';

function FileThumb({
  file,
}: {
  file: { placeholder?: import('filevora/types').Placeholder | null };
}) {
  const { src, backgroundColor, aspectRatio, textColor } = usePlaceholder(
    file.placeholder,
  );
  const [loaded, setLoaded] = useState(false);

  return (
    <div
      style={{
        position: 'relative',
        aspectRatio: aspectRatio ?? 1,
        backgroundColor,
        color: textColor,
        overflow: 'hidden',
      }}
    >
      {src ? (
        <img
          src={src}
          alt=""
          aria-hidden
          onLoad={() => setLoaded(true)}
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            objectFit: 'cover',
            opacity: loaded ? 0 : 1,
            transition: 'opacity 200ms ease-out',
          }}
        />
      ) : null}
      {/* Full image on top; placeholder blurs away when loaded */}
      <img
        src={file.url}
        alt=""
        onLoad={() => setLoaded(true)}
        style={{
          position: 'relative',
          width: '100%',
          height: '100%',
          objectFit: 'cover',
          opacity: loaded ? 1 : 0,
          transition: 'opacity 200ms ease-out',
        }}
      />
    </div>
  );
}
```

The hook returns memoized fields only; your app owns all markup.