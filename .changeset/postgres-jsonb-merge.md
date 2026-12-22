---
"@softzweig/spindle-drizzle": minor
---

Add the `mergeJson` patch operator to `PostgresRepository`. `patch` and `patchWhere` accept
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
