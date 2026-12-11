# LIST_QUERY_INVALID

A list filter is invalid. The error names the parameter and the values it accepts.

Category: `config`. HTTP 400. Retryable: false.

GET /files rejects an unknown type, sort, date, or range instead of ignoring it.

- fix_list_query: Read the parameter named in the error. type is image, video, document, or audio. sort is created, updated, size, or filename. order is asc or desc.

