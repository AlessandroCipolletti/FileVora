# DELIVERY_MALFORMED

The delivery token is malformed.

Category: `auth`. HTTP 403. Retryable: false.

The token is not a base64 payload plus an HMAC. It was truncated or was not produced by signUrl.

- sign_again: Call signUrl again and use the returned URL unchanged.

