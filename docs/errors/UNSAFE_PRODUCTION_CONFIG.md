# UNSAFE_PRODUCTION_CONFIG

Production SQLite metadata must set `FILES_SINGLE_HOST_ACK=true`. Object bytes are stored in S3, not on a local disk.

## Fix

- ack_storage: Set `FILES_SINGLE_HOST_ACK=true` only when a single host may use that SQLite file. Prefer Postgres for more than one machine.
