---
"@softzweig/spindle-core": minor
"@softzweig/spindle-drizzle": minor
---

Add ranked PostgreSQL full-text search pagination through
`PostgresRepository.search()` and export `buildSearchVector()` from
`@softzweig/spindle-drizzle/pg-core`.

- `AbstractRepository` extracts its page orchestration into a protected `paginateRows()`
  method, so ranked search shares limit validation, cursor encoding and page slicing without
  changing existing adapters or public pagination contracts.
- `search()` tokenizes and normalizes user queries into a safe prefix-aware `tsquery`
  with AND semantics, applies existing `where` filters, ranks with `ts_rank` and pages by
  relevance descending then id ascending using the existing cursor format.
- `buildSearchVector()` supports implicit A to D weight assignment and explicit weights,
  nullable fields and custom text search configurations defaulting to `simple`, and renders
  column fields unqualified so the expression works in Drizzle GIN index definitions,
  `generatedAlwaysAs` columns and `search` queries.
- Custom SQL vectors and existing `tsvector` columns remain supported, and SQL expressions
  never appear in cursors or public ordering options.
