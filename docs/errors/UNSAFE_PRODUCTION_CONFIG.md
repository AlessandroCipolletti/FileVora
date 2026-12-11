# UNSAFE_PRODUCTION_CONFIG

Production SQLite metadata must set `FILEVORA_SINGLE_HOST_ACK=true`. Object bytes are stored in S3, not on a local disk.

## Fix

- ack_storage: Set `FILEVORA_SINGLE_HOST_ACK=true` only when a single host may use that SQLite file. Prefer Postgres for more than one machine.
