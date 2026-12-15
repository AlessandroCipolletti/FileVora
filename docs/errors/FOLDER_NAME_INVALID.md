# FOLDER_NAME_INVALID

The folder name is empty, too long, or contains a forbidden character.

Category: `config`. HTTP 400. Retryable: false.

After trim, a folder name must be 1 to 255 characters and must not be ".", "..", contain a slash or backslash, or contain a control character.

- fix_name: Send a trimmed name without slashes, backslashes, or control characters.

