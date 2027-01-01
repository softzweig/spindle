# @softzweig/spindle-core

## 0.4.0

### Minor Changes

- [#42](https://github.com/softzweig/spindle/pull/42) [`b0287df`](https://github.com/softzweig/spindle/commit/b0287dfd5684c5ed8c4c65a55794f2a460653d19) Thanks [@vinznt](https://github.com/vinznt)! - Add ranked PostgreSQL full-text search pagination through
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

## 0.3.1

### Patch Changes

- [#39](https://github.com/softzweig/spindle/pull/39) [`8c748e2`](https://github.com/softzweig/spindle/commit/8c748e2fc9502aae31fa8dfd8abbe9a9adc2896f) Thanks [@vinznt](https://github.com/vinznt)! - Add `SpindlePaginationError`, a `TypeError` subclass thrown for every page request the
  pagination layer refuses: a malformed cursor, a cursor read in another order, an `orderBy`
  key or value a backend cannot walk, and a sort value a cursor cannot carry. A transport can
  match it to remap a bad page request to a client error without catching every `TypeError`.

## 0.3.0

### Minor Changes

- [#38](https://github.com/softzweig/spindle/pull/38) [`93cbb79`](https://github.com/softzweig/spindle/commit/93cbb79dc2eb2202ae817e7dc5dd3981df2da3f4) Thanks [@vinznt](https://github.com/vinznt)! - Replace `Repository.list` with `Repository.paginate` and reshape paging around a per-call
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

## 0.2.0

### Minor Changes

- [`2a7a30a`](https://github.com/softzweig/spindle/commit/2a7a30a3fd14860dae1c11d5c031f83e6fe69d73) Thanks [@vinznt](https://github.com/vinznt)! - Add the `LIMITED` error code for rate limits and quotas, with `ServiceError.limited()` and `RepositoryError.limited()`, and export `SpindleFailureDetails` as the shared details type.

## 0.1.2

### Patch Changes

- [`05e3b44`](https://github.com/softzweig/spindle/commit/05e3b44c14b15eed7d3d5169074b5dd127fd40c0) Thanks [@vinznt](https://github.com/vinznt)! - Add a `default` condition to every `exports` subpath so the ESM build also resolves for
  consumers and tools that do not match the `import` condition.

- [`204b8db`](https://github.com/softzweig/spindle/commit/204b8db40c8ef8b836c887d3091272bf0ebd4e10) Thanks [@vinznt](https://github.com/vinznt)! - Fixes not using `limit: 1` within `findOne` implementation

## 0.1.1

### Patch Changes

- [`13afa65`](https://github.com/softzweig/spindle/commit/13afa65ab62032528a469ad59b1755496f8ff2e9) Thanks [@vinznt](https://github.com/vinznt)! - Fixed assertions in ServiceError not actually returning "asserts condition"

## 0.1.0

### Minor Changes

- [`108cf7e`](https://github.com/softzweig/spindle/commit/108cf7efcd075b24b2610708fb2b5c16bcfbdb4d) Thanks [@vinznt](https://github.com/vinznt)! - First release.
  
  - `@softzweig/spindle-core` carries services with a deferred `ServiceExecution` model, transactions
    with savepoints, lazy context members, keyset paginated repositories, and one `SpindleErrorCode`
    vocabulary behind both `ServiceError` and `RepositoryError`.
  - `@softzweig/spindle-drizzle` binds repositories to any drizzle driver for Postgres and SQLite,
    with `pagingById` and `pagingByCreatedAt` for the two common orders.
  - `@softzweig/spindle-memory` is an in-memory repository held to the same contract, for tests and
    early wiring.

- [`5151592`](https://github.com/softzweig/spindle/commit/51515926cb9beb430cf7b95c289c913e033cd223) Thanks [@vinznt](https://github.com/vinznt)! - Constraint failures arrive as a `RepositoryError` instead of a driver's own error.
  
  - `RepositoryError` gains the same factories as `ServiceError` (`of`, `notFound`, `invalidInput`,
    `forbidden`, `conflict`, `preconditionFailed`, `unavailable`, `unknown`), so an adapter reports
    the codes its backend can actually detect.
  - Both errors extend `SpindleError`, the base that carries `code`, `message` and `details`. They
    stay separate classes, but a transport mapping checks the base once instead of listing every
    layer, and `toServiceFailure` maps any `SpindleError` without being changed again.
  - `@softzweig/spindle-drizzle` translates constraint failures on insert, update and delete: a
    unique index or primary key becomes `conflict`, and a not-null, foreign key or check violation
    becomes `invalid_input`. The driver's own message and code are kept, and anything else is
    rethrown untouched with its original stack. The mapping is exported as `toRepositoryError` for
    statements written by hand.
  - `@softzweig/spindle-memory` rejects inserting an id that already exists with `conflict`, the
    answer a primary key gives, instead of silently replacing the row.
  - The shared repository contract covers the duplicate insert, so all three adapters are held to
    it.
  
  A service that lets one of these escape now reports `conflict` or `invalid_input` through
  `toServiceFailure`, instead of collapsing into `unknown`.
