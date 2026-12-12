---
name: "Filevora 1.2 Usage — Step 02: Policy quota"
overview: "Add UploadPolicy.tenantQuotaBytes (and ownerQuotaBytes if clean); resolve limit source policy|config|none; types + HTTP policy wiring."
todos:
  - id: policy
    content: "Extend UploadPolicy and assertQuota resolution from ctx.policy"
    status: completed
isProject: true
---

# Step 02 — Per-tenant policy quota

`null` = unlimited; `undefined` = config fallback. Report `source` in later usage response.
