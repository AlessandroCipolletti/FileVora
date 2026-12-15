# Placeholders

Filevora 1.9 adds optional `placeholder` metadata on file records: ThumbHash (default), optional BlurHash, dominant color, and display dimensions. Values appear only on authorized metadata surfaces ([ADR 0041](../adr/0041-image-video-placeholders.md), [security](security.md)).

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