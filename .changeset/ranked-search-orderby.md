---
"@softzweig/spindle-drizzle": minor
---

`PostgresRepository.search()` accepts `orderBy` to break ties between equally relevant matches. Relevance always ranks first: the requested `orderBy`, or the repository's default order when omitted, applies after the relevance score, and `id` stays the final tie-breaker, resolved the same way as `paginate`. The cursor carries the resolved order, so a token replayed with another `orderBy` throws `SpindlePaginationError`.
