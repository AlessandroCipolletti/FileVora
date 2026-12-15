# FOLDER_TOO_DEEP

The folder tree is deeper than 32 levels.

Category: `config`. HTTP 422. Retryable: false.

Depth is 1-based from the root. The 32nd nested folder is allowed. The 33rd, or a move that would push a descendant past 32, is rejected.

- flatten: Move the folder closer to the root, or shorten the chain.

