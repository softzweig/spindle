---
"@softzweig/spindle-drizzle": minor
---

Consolidate the search builders around `buildSearchSubject()` and a `SearchSubject` class. A subject carries the weighted fields and answers `vector()` and `text()` with lazily built, memoized expressions, so one subject serves `PostgresRepository.search()` and the GIN index helpers alike. `buildSearchVector()` and `buildSearchText()` remain as helpers returning a single expression.

`PostgresRepository.search()` takes one `subject` property instead of separate `vector` and `text` properties: it accepts a `SearchSubject`, a column, a SQL expression or a `(table, config)` callback, and `mode` selects which expression applies (`prefix` by default, or `contains` / `fuzzy`). A subject carries its text search configuration and ranking fields, so `config` and `weights` only apply to raw targets and `weights` overrides a subject's fields. `searchTextIndex()` and `searchVectorIndex()` accept a subject as well as a column or SQL expression. `SearchSubjectInput`, `SearchSubjectOptions` and `SearchSubjectPart` replace the `SearchVector*` types, and `SearchPageRequest` replaces the separate prefix, contains and fuzzy request types.

`createSearchSubject`, `SearchColumns` and `SearchSubjectFactory` support reusable column-based subject factories, so one field declaration serves both GIN index definitions and `search` subject callbacks.
