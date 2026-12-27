---
"@softzweig/spindle-core": minor
"@softzweig/spindle-drizzle": minor
"@softzweig/spindle-memory": minor
---

Replace `Repository.list` with `Repository.paginate` and reshape paging around a per-call
`orderBy` and an opaque cursor.

- A page request is `{ limit, cursor?, where?, orderBy? }`; the `filter` field is renamed to
  `where`.
- `orderBy` names entity fields and directions (`{ key: "asc" }`), applied in the order they
  are given. Only non-nullable scalar fields can be ordered by. The `id` is appended as the
  tie-breaker with the direction of the last key unless the order lists it.
- The order falls back to the repository's default, declared at construction (`{ orderBy }`
  on `AbstractDrizzleRepository`, `MemoryRepository` and the dialect `of` factories), then to
  `id` ascending. `MemoryRepository.byCreatedAt` remains as a preset.
- `nextCursor` is now an opaque base64url token carrying the resolved order and the last
  row's sort values; `Page` has a single generic and the `TCursor` generic is gone. Replaying
  a cursor with a different `orderBy` throws a `TypeError`.
- `toPage` takes a reader that returns the opaque token (`string`) instead of a `TCursor`.
- Removed: `Paging`, `ListRequest`, `DrizzlePaging`, `DrizzleCursorKey`, `CreatedAtCursor`,
  `MemoryPaging`, `pagingById` and `pagingByCreatedAt`.
- `AbstractRepository`'s constructor takes a named-arguments object
  `{ context, createTransaction, orderBy? }`.
