# ASSET_NOT_FOUND

No original object was found for this asset id in the caller's tenant.

Category: `storage`. HTTP 404. Retryable: false.

The id is missing from `filevora_assets` for this tenant. Redis is not an asset registry.

- check_id: Use the `assetId` returned when the upload session was created.
