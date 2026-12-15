# FILE_NAME_INVALID

The file name is empty, too long, or contains a forbidden character.

Category: `config`. HTTP 400. Retryable: false.

A public file name uses the same rules as a folder name. A dot inside a name such as report.pdf is valid. The name was not written.

- fix_name: Send a trimmed name of 1 to 255 characters without slashes, backslashes, or control characters.

