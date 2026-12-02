---
"@softzweig/spindle-drizzle": minor
---

Let `insert` accept the values a table can fill itself. `AbstractDrizzleRepository` gains a `TInsert` generic that defaults to `EntityInsert<TEntity>`, and the PostgreSQL and SQLite identity bindings set it to the table's `InferInsertModel`. A column the database generates, a serial id or a `defaultNow()` timestamp for instance, can now be left out of `insert` and comes back filled on the returned entity. Repositories that map rows to their own entities keep the entity's insert shape, because column values would bypass that mapping.
