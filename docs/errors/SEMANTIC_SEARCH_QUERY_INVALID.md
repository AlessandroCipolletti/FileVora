# SEMANTIC_SEARCH_QUERY_INVALID

A search field is invalid. The error names the field and the constraint it breaks.

Category: `config`. HTTP 400. Retryable: false.

POST /files/semantic-search rejects an empty or oversized query, a minScore outside 0 to 1, a maxResults outside 1 to 1000, an invalid filter, or a cursor that belongs to another query.

- fix_semantic_search_query: Read the field named in the error. query is 1 to 2000 characters, minScore is 0 to 1, maxResults is 1 to 1000. Keep the query, minScore, maxResults, and every filter unchanged when you pass nextCursor, or omit cursor to start over.

