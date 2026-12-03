---
"@softzweig/spindle-drizzle": minor
---

Conditions compose. `and(...)` and `or(...)` take filter conditions and apply them to the
column their filter key resolved to, reusing drizzle's own `and` and `or`, so one key can
express several operators (#28):

```ts
await assets.findMany({ key: or(ilike("%.png"), like("%.jpg")) });
// ... where ("key" ilike $1 or "key" like $2)
```

An empty `and` is true and an empty `or` is false, the identities drizzle's own functions
give them.
