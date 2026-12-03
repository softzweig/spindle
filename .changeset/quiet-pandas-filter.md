---
"@softzweig/spindle-drizzle": minor
---

Filter values can carry an operator. A value may now be a condition, a small branded object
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
