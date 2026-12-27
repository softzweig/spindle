---
"@softzweig/spindle-core": patch
"@softzweig/spindle-drizzle": patch
"@softzweig/spindle-memory": patch
---

Add `SpindlePaginationError`, a `TypeError` subclass thrown for every page request the
pagination layer refuses: a malformed cursor, a cursor read in another order, an `orderBy`
key or value a backend cannot walk, and a sort value a cursor cannot carry. A transport can
match it to remap a bad page request to a client error without catching every `TypeError`.
