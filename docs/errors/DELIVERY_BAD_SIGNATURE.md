# DELIVERY_BAD_SIGNATURE

The delivery signature is invalid.

Category: `auth`. HTTP 403. Retryable: false.

The HMAC does not match any configured signing key. The URL was edited, or it was signed by a key that has been removed.

- check_keys: Keep the previous key in FILEVORA_SIGNING_SECRET while tokens signed with it are still valid.

