# TRASH_DISABLED

Trash is disabled for this request. Nothing was saved.

Category: `config`. HTTP 409. Retryable: false.

The request policy set trashEnabled to false. DELETE without permanent=true still purges. Explicit trash, restore, and empty-trash write nothing. Omitting trashEnabled keeps the explicit routes available.

- omit_or_enable: Omit policy.trashEnabled to keep explicit trash, or set it to true when this tenant should soft-delete.
