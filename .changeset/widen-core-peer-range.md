---
"@softzweig/spindle-drizzle": patch
"@softzweig/spindle-memory": patch
---

Widen the core peer range. The adapters declared `@softzweig/spindle-core` as `workspace:*`, which packs to the exact core version they were built against; they now use `workspace:^`, which packs to `^0.1.2`. The adapters only need core's 0.1 API, so any 0.1.x core satisfies the peer and a core patch release no longer reports an unmet peer.
