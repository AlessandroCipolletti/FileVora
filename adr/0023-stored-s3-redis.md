# 0023. Stored metadata, Redis, and S3 only

Filevora has one production shape. `createFiles` requires a host database (`FILEVORA_DATABASE_URL`), Redis (`REDIS_URL`), and S3-compatible object storage (AWS or MinIO). Processing jobs run on BullMQ in a separate `filevora worker` process. Gemini descriptions stay optional.

Lite metadata, filesystem object storage, and the filesystem queue are removed. There is no compatibility shim. Hosts keep product rows and store Filevora asset ids. Filevora owns library items, versions, and delivery.

This supersedes the dual-mode choice in [0019](0019-lite-vs-stored-metadata.md) and the filesystem queue in [0021](0021-filesystem-queue.md).
