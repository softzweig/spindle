---
"@softzweig/spindle-core": patch
"@softzweig/spindle-drizzle": patch
"@softzweig/spindle-memory": patch
---

Add a `default` condition to every `exports` subpath so the ESM build also resolves for
consumers and tools that do not match the `import` condition.
