---
"@softzweig/spindle-drizzle": minor
---

Keep the row's own type in the identity bindings. `PostgresRepository` and `SqliteRepository` now default their entity to the new `RowEntity<TTable>` instead of `Entity & InferSelectModel<TTable>`, so filters and inserts no longer accept properties the table does not have, and a row that already carries an id stays exactly the selected type. Their `of` factory also takes the paging spec, whose entity and cursor flow into the repository, so `PostgresRepository.of(db, table, pagingByCreatedAt<Asset>)` pages newest first without widening the entity to `Entity`.
