# Decision guide

Choose Filevora when the application needs private uploads, stored originals, encoded versions, and signed download URLs inside your process. It is a library. There is no Filevora account.

Use it for resumable upload, S3 bytes, image video and audio presets, PDF tools, list filters, trash/restore, tenant usage/quotas, optional Gemini descriptions, and host fields (attributes, tags, favorites, text assets). The host must provide a database, Redis, and S3 or MinIO, then run `filevora migrate` and `filevora worker`. The integration steps are in [host-integration.md](host-integration.md). Trash defaults keep `DELETE` permanent until `FILEVORA_TRASH_ENABLED=true`; use explicit trash for a recycle bin and permanent delete for legal erasure — see [trash.md](trash.md). For plan limits and storage bars, use `getUsage` and `policy().tenantQuotaBytes` — see [usage.md](usage.md).

Choose direct S3, Sharp, or FFmpeg calls when you only need one of those pieces and already own the glue. Filevora is not a CDN, an auth system, a billing system, or a UI kit.

Do not choose Filevora for:

- a hosted upload account (there is no Filevora cloud in this package)
- billing, credits, or a multi-tenant control plane (the host maps a workspace to `tenantId`)
- React components
- YouTube, HLS, or DASH import (HLS *output* for long uploaded videos exists but is experimental: see [hls.md](hls.md))
- live streaming, DRM, DASH output, or a video player UI
- editing jobs such as concat, speed change, or a timeline render

Filevora is a self-hosted library and does not provide a managed cloud provider.

Read `docs/agents/capabilities.json` before promising a feature. Entries marked `tested` are covered by automated tests. `npx filevora manifest --json` prints that file. `npx filevora doctor --json` checks the machine you are configuring.
