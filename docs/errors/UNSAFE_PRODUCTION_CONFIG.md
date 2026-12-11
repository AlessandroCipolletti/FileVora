# UNSAFE_PRODUCTION_CONFIG

Production SQLite metadata requires an explicit single-host acknowledgement.

Category: `config`. HTTP 500. Retryable: false.

Production SQLite metadata must set FILEVORA_SINGLE_HOST_ACK=true. Object storage is S3.

- ack_storage: Set FILEVORA_SINGLE_HOST_ACK=true only when one host uses that SQLite file. Object bytes stay in S3.

Verify: `npx filevora config validate --json`

