# FEATURE_REQUIRES_STORED_MODE

This code remains in the catalog for older clients. Current Filevora always uses the host database. If you see it, set `FILEVORA_DATABASE_URL` and run `npx filevora migrate`.

## Fix

- set_database: Set `FILEVORA_DATABASE_URL` to the host database.
- migrate: `npx filevora migrate`
