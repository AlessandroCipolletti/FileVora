# Security

Filevora accepts attacker-controlled bytes on its upload routes. This file records the rules for this repository.

Report vulnerabilities through a private GitHub security advisory on [AlessandroCipolletti/Filevora](https://github.com/AlessandroCipolletti/Filevora). Do not open a public issue for an unfixed vulnerability.

## Boundaries

- The host application authenticates users. Filevora does not create accounts or API keys.
- `authenticate` and `authorize` are required to construct the HTTP handler. There is no default allow.
- Tenant and owner ids used for authorization come from the host principal, not from the request body.
- Browser code must not receive S3 secret keys, the signing secret, database URLs, or a future managed API key.
- Managed cloud configuration keys are reserved. Setting the provider to `managed` or `hybrid` fails. Leaving the keys unset is the normal path.
- Error JSON does not include stack traces. Context objects pass through secret redaction.
- Production SQLite metadata must set `FILEVORA_SINGLE_HOST_ACK=true`. Object bytes are stored in S3, not on a local disk.
- Serverless and edge runtimes cannot auto-spawn a worker.

## Enforced in this repository

Checksum verification, MIME sniffing, object-key confinement, signed delivery, webhook signatures, and FFmpeg process limits are covered by tests. See `docs/security.md`. OCR, a hosted account, and filesystem object storage are unsupported.
