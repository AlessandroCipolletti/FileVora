# DELIVERY_IP_DENIED

The delivery URL is bound to a different IP.

Category: `auth`. HTTP 403. Retryable: false.

The token contains an ip claim and the request IP does not match it.

- resign: Sign again without ip, or from the client that will fetch the URL.

