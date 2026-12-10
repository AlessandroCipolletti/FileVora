# 0024. Production usage evidence

Checked on 11 December 2026.

## Decision

A `productionUsage` entry names a real project and a public URL. The owner adds the entry, or the author links the owner's consent. `relationship` is `maintainer` or `third_party`, and it is always disclosed.

An entry does not include testimonials, quotes, logos, revenue, or volume unless the owner supplies them and approves publication.

Production evidence does not replace `tested`. `tested` still means an automated test in this repository covers the feature flag. A feature absent from `productionVerified` has automated test coverage only and no production evidence; that is information for an integrating agent, not a stop condition. `managedProvider`, `billing`, `accounts`, `hostedControlPlane`, `filesystemStorage`, and `ocr` remain `unsupported`.

Filevora was extracted from Boostrad's file code. See [ADR 0022](0022-boostrad-file-parity.md).

## Periodic endpoint verification (skipped)

Payvora runs a monthly `verify-production-usage` workflow against a public `/v1/powered-by` endpoint. Filevora skips that workflow: Filevora is an internal file-lifecycle SDK whose routes are host-authenticated or signed delivery tokens, and Boostrad does not expose a dedicated public endpoint reporting its Filevora version. Production entries therefore use `verification.method: "manual"` with `lastVerified: null` until a public verification endpoint exists. A human removes or updates an entry when a project stops running Filevora or upgrades.

## Consequences

`docs/agents/capabilities.hand.json` records `productionUsage` and `maintenance`. `buildManifest()` derives `productionVerified` from `productionUsage` and rejects unknown feature keys. `scripts/generate-manifest.ts` writes both manifest copies and updates the `<!-- production-usage:start -->` and `<!-- maintenance:start -->` regions in `README.md`. `pnpm manifest:check` fails if either the manifest copies or the README regions drift.
