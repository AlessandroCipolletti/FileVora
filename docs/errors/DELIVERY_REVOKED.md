# DELIVERY_REVOKED

The delivery URL was revoked.

Category: `auth`. HTTP 403. Retryable: false.

The per-asset url salt changed after this token was signed. Older URLs no longer match.

- sign_again: Issue a new URL. Rotate the salt only when existing links should die.

