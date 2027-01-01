---
"@softzweig/spindle-drizzle": minor
---

Search cursors carry the search mode in their logical order: the relevance key is `$search.relevance.prefix`, `$search.relevance.contains` or `$search.relevance.fuzzy`. Replaying a cursor with another mode throws `SpindlePaginationError` instead of resuming at a score from a different scale. Prefix cursors issued before this change use the bare `$search.relevance` key and are rejected; start a fresh page when resuming after an upgrade.
