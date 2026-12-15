# FOLDER_CYCLE

A folder cannot move under itself or a descendant.

Category: `config`. HTTP 409. Retryable: false.

The destination is the folder itself or a folder inside it. The move was not applied.

- choose_parent: Pick a parent that is not this folder or one of its descendants. Null is the root.

