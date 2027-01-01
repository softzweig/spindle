# @softzweig/spindle-drizzle

## 0.9.0

### Minor Changes

- [#50](https://github.com/softzweig/spindle/pull/50) [`f60291c`](https://github.com/softzweig/spindle/commit/f60291c226e8e04604487ae009209c64db7beb39) Thanks [@vinznt](https://github.com/vinznt)! - Consolidate the search builders around `buildSearchSubject()` and a `SearchSubject` class. A subject carries the weighted fields and answers `vector()` and `text()` with lazily built, memoized expressions, so one subject serves `PostgresRepository.search()` and the GIN index helpers alike. `buildSearchVector()` and `buildSearchText()` remain as helpers returning a single expression.
  
  `PostgresRepository.search()` takes one `subject` property instead of separate `vector` and `text` properties: it accepts a `SearchSubject`, a column, a SQL expression or a `(table, config)` callback, and `mode` selects which expression applies (`prefix` by default, or `contains` / `fuzzy`). A subject carries its text search configuration and ranking fields, so `config` and `weights` only apply to raw targets and `weights` overrides a subject's fields. `searchTextIndex()` and `searchVectorIndex()` accept a subject as well as a column or SQL expression. `SearchSubjectInput`, `SearchSubjectOptions` and `SearchSubjectPart` replace the `SearchVector*` types, and `SearchPageRequest` replaces the separate prefix, contains and fuzzy request types.
  
  `createSearchSubject`, `SearchColumns` and `SearchSubjectFactory` support reusable column-based subject factories, so one field declaration serves both GIN index definitions and `search` subject callbacks.

## 0.8.0

### Minor Changes

- [#48](https://github.com/softzweig/spindle/pull/48) [`8689316`](https://github.com/softzweig/spindle/commit/8689316df7c177d543da66880ddbcbed7b106a85) Thanks [@vinznt](https://github.com/vinznt)! - Search cursors carry the search mode in their logical order: the relevance key is `$search.relevance.prefix`, `$search.relevance.contains` or `$search.relevance.fuzzy`. Replaying a cursor with another mode throws `SpindlePaginationError` instead of resuming at a score from a different scale. Prefix cursors issued before this change use the bare `$search.relevance` key and are rejected; start a fresh page when resuming after an upgrade.

- [#46](https://github.com/softzweig/spindle/pull/46) [`f9bbe8c`](https://github.com/softzweig/spindle/commit/f9bbe8cf72ad7eb88a57a60e2a0812e225fe2c3a) Thanks [@vinznt](https://github.com/vinznt)! - Add `buildSearchText()`, `searchTextIndex()` and `searchVectorIndex()` GIN index helpers, and two opt-in text search modes to `PostgresRepository.search()` alongside prefix full-text search: `mode: "contains"` and `mode: "fuzzy"`. `buildSearchText()` builds a non-null concatenated text expression and takes the same implicit and explicit A to D field weights as `buildSearchVector()`; both modes accept a column, SQL expression or callback as `text` and optional `weights` ranking fields, ranking matches by the average per-token weighted field score for the fields that contain a token literally. Contains matching requires every token of any length, including short numeric tokens, to appear as a case-insensitive literal substring, and does not need the `pg_trgm` extension for matching. Fuzzy matching requires `pg_trgm`, matches tokens of at least three characters by substring or word similarity, and scores literal tokens from field coverage without evaluating `word_similarity`. Ranked searches sort by the projected relevance score, so the score is evaluated once per row. Prefix behavior, filters, cursor format and pagination are kept, and the `pg_trgm` extension remains caller-managed. Contains and fuzzy matching are intended for short fields and selective queries; the README documents the measurements behind preferring prefix search for long content.

- [#48](https://github.com/softzweig/spindle/pull/48) [`8689316`](https://github.com/softzweig/spindle/commit/8689316df7c177d543da66880ddbcbed7b106a85) Thanks [@vinznt](https://github.com/vinznt)! - `PostgresRepository.search()` accepts `orderBy` to break ties between equally relevant matches. Relevance always ranks first: the requested `orderBy`, or the repository's default order when omitted, applies after the relevance score, and `id` stays the final tie-breaker, resolved the same way as `paginate`. The cursor carries the resolved order, so a token replayed with another `orderBy` throws `SpindlePaginationError`.

## 0.7.0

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

### Patch Changes

- Updated dependencies [[`b0287df`](https://github.com/softzweig/spindle/commit/b0287dfd5684c5ed8c4c65a55794f2a460653d19)]:
  - @softzweig/spindle-core@0.4.0

## 0.6.1

### Patch Changes

- [#39](https://github.com/softzweig/spindle/pull/39) [`8c748e2`](https://github.com/softzweig/spindle/commit/8c748e2fc9502aae31fa8dfd8abbe9a9adc2896f) Thanks [@vinznt](https://github.com/vinznt)! - Add `SpindlePaginationError`, a `TypeError` subclass thrown for every page request the
  pagination layer refuses: a malformed cursor, a cursor read in another order, an `orderBy`
  key or value a backend cannot walk, and a sort value a cursor cannot carry. A transport can
  match it to remap a bad page request to a client error without catching every `TypeError`.
- Updated dependencies [[`8c748e2`](https://github.com/softzweig/spindle/commit/8c748e2fc9502aae31fa8dfd8abbe9a9adc2896f)]:
  - @softzweig/spindle-core@0.3.1

## 0.6.0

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

### Patch Changes

- [`380f1b6`](https://github.com/softzweig/spindle/commit/380f1b69090e5cd50c55b2c211503d5a722259a9) Thanks [@vinznt](https://github.com/vinznt)! - Add `mergeJsonDeep(value)`, a shorthand for `mergeJson(value, { depth: Infinity })` that
  recursively merges every nested object in a JSON patch.
- Updated dependencies [[`93cbb79`](https://github.com/softzweig/spindle/commit/93cbb79dc2eb2202ae817e7dc5dd3981df2da3f4)]:
  - @softzweig/spindle-core@0.3.0

## 0.5.0

### Minor Changes

- [#34](https://github.com/softzweig/spindle/pull/34) [`433025f`](https://github.com/softzweig/spindle/commit/433025ff79ce93e864cda9cb93736cc028adb4d3) Thanks [@vinznt](https://github.com/vinznt)! - Add the `mergeJson` patch operator to `PostgresRepository`. `patch` and `patchWhere` accept
  `mergeJson(...)` values that merge into `jsonb` and `json` columns inside the PostgreSQL
  `UPDATE` statement. The merge reads the current value in the database, so concurrent patches
  of the same row do not overwrite each other's keys. A plain `json` column is cast to `jsonb`
  for the merge and back.
  
  ```ts
  await documents.patch(id, mergeJson({ metadata: mergeJson({ theme: "dark" }) }));
  ```
  
  `mergeJson` wraps the whole patch or a single JSON field value. Only objects wrapped in
  `mergeJson` are merged; plain objects replace the existing value at their path. A nested
  `mergeJson` still merges with the existing value at its path, even inside a replaced plain
  object. An explicit `{ depth }` merges additional plain object levels beneath that wrapper
  (default `1`, `Infinity` for all levels). A `null` or non-object current value is treated
  as an empty object.
  
  Inside a merged object, `null`, arrays and scalars replace values wholesale, while
  `undefined` properties are omitted. Merging a non-object field value, placing `mergeJson`
  inside an array, or merging a non-serializable value throws `TypeError`, and a wrapped patch
  can still replace a JSON column with `null`, an array or a scalar.

## 0.4.0

### Minor Changes

- [#29](https://github.com/softzweig/spindle/pull/29) [`fd5506b`](https://github.com/softzweig/spindle/commit/fd5506bcf43f9bc2e4572a150f552cf82f14d142) Thanks [@vinznt](https://github.com/vinznt)! - Conditions compose. `and(...)` and `or(...)` take filter conditions and apply them to the
  column their filter key resolved to, reusing drizzle's own `and` and `or`, so one key can
  express several operators ([#28](https://github.com/softzweig/spindle/issues/28)):
  
  ```ts
  await assets.findMany({ key: or(ilike("%.png"), like("%.jpg")) });
  // ... where ("key" ilike $1 or "key" like $2)
  ```
  
  An empty `and` is true and an empty `or` is false, the identities drizzle's own functions
  give them.

## 0.3.0

### Minor Changes

- [#26](https://github.com/softzweig/spindle/pull/26) [`c4b7ed7`](https://github.com/softzweig/spindle/commit/c4b7ed7c9f8d36f6d2622562d59d75dabc2a5e0e) Thanks [@vinznt](https://github.com/vinznt)! - Filter values can carry an operator. A value may now be a condition, a small branded object
  that builds its own clause from the column the key resolved to, so `ilike`, ranges and
  comparisons no longer need a custom repository method.
  
  - The new `filter` module exposes `condition` and helpers that delegate to drizzle's own
    operators (`eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `between`, `notBetween`, `like`,
    `notLike`, `oneOf`, `noneOf`, `isNotNull`), so the emitted clause is the driver's and no
    dialect is reimplemented. `ilike` and `notIlike` are in the same set, marked Postgres
    only, matching the flat operator surface drizzle itself exports; SQLite rejects them and
    its `like` is already case insensitive for ASCII.
  - `where` recognises a condition before the scalar, array and `null` cases, so conditions
    work for reads and writes alike, `list`, `count`, `findOne`, `exists`, `patchWhere` and
    `deleteWhere` included.
  - The default filter value widens to `DrizzleFilterValue` (`SQL | FilterCondition`) in
    `AbstractDrizzleRepository` and in both dialect bindings, so `PostgresRepository.of` and
    `SqliteRepository.of` accept conditions without extra generics.

## 0.2.1

### Patch Changes

- Updated dependencies [[`2a7a30a`](https://github.com/softzweig/spindle/commit/2a7a30a3fd14860dae1c11d5c031f83e6fe69d73)]:
  - @softzweig/spindle-core@0.2.0

## 0.2.0

### Minor Changes

- [`0b1883f`](https://github.com/softzweig/spindle/commit/0b1883f2b83ee6b10a7921443abb827f4521091c) Thanks [@vinznt](https://github.com/vinznt)! - Let `insert` accept the values a table can fill itself. `AbstractDrizzleRepository` gains a `TInsert` generic that defaults to `EntityInsert<TEntity>`, and the PostgreSQL and SQLite identity bindings set it to the table's `InferInsertModel`. A column the database generates, a serial id or a `defaultNow()` timestamp for instance, can now be left out of `insert` and comes back filled on the returned entity. Repositories that map rows to their own entities keep the entity's insert shape, because column values would bypass that mapping.

- [`0b1883f`](https://github.com/softzweig/spindle/commit/0b1883f2b83ee6b10a7921443abb827f4521091c) Thanks [@vinznt](https://github.com/vinznt)! - Keep the row's own type in the identity bindings. `PostgresRepository` and `SqliteRepository` now default their entity to the new `RowEntity<TTable>` instead of `Entity & InferSelectModel<TTable>`, so filters and inserts no longer accept properties the table does not have, and a row that already carries an id stays exactly the selected type. Their `of` factory also takes the paging spec, whose entity and cursor flow into the repository, so `PostgresRepository.of(db, table, pagingByCreatedAt<Asset>)` pages newest first without widening the entity to `Entity`.

## 0.1.3

### Patch Changes

- [`4beec21`](https://github.com/softzweig/spindle/commit/4beec21a263fa4e842c9ed7eda6d7f8b17bd29be) Thanks [@vinznt](https://github.com/vinznt)! - Widen the core peer range. The adapters declared `@softzweig/spindle-core` as `workspace:*`, which packs to the exact core version they were built against; they now use `workspace:^`, which packs to `^0.1.2`. The adapters only need core's 0.1 API, so any 0.1.x core satisfies the peer and a core patch release no longer reports an unmet peer.

## 0.1.2

### Patch Changes

- [`05e3b44`](https://github.com/softzweig/spindle/commit/05e3b44c14b15eed7d3d5169074b5dd127fd40c0) Thanks [@vinznt](https://github.com/vinznt)! - Add a `default` condition to every `exports` subpath so the ESM build also resolves for
  consumers and tools that do not match the `import` condition.
- Updated dependencies [[`05e3b44`](https://github.com/softzweig/spindle/commit/05e3b44c14b15eed7d3d5169074b5dd127fd40c0), [`204b8db`](https://github.com/softzweig/spindle/commit/204b8db40c8ef8b836c887d3091272bf0ebd4e10)]:
  - @softzweig/spindle-core@0.1.2

## 0.1.1

### Patch Changes

- Updated dependencies [[`13afa65`](https://github.com/softzweig/spindle/commit/13afa65ab62032528a469ad59b1755496f8ff2e9)]:
  - @softzweig/spindle-core@0.1.1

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

### Patch Changes

- Updated dependencies [[`108cf7e`](https://github.com/softzweig/spindle/commit/108cf7efcd075b24b2610708fb2b5c16bcfbdb4d), [`5151592`](https://github.com/softzweig/spindle/commit/51515926cb9beb430cf7b95c289c913e033cd223)]:
  - @softzweig/spindle-core@0.1.0
