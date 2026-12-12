---
name: "Filevora 1.2 Usage — Step 04: Usage + cache"
overview: "Implement getUsage aggregates (quota/storage/trash/byType), Redis filevora:usage: cache with TTL config, invalidate on mutations."
todos:
  - id: usage
    content: "UsageReport schemaVersion 1; aggregates; cache; never use cache in enforcement"
    status: completed
isProject: true
---

# Step 04 — Usage computation and cache

Config `usage.cacheTtlSeconds` / `FILEVORA_USAGE_CACHE_TTL_SECONDS` default 30.
