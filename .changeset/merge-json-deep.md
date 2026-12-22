---
"@softzweig/spindle-drizzle": patch
---

Add `mergeJsonDeep(value)`, a shorthand for `mergeJson(value, { depth: Infinity })` that
recursively merges every nested object in a JSON patch.
