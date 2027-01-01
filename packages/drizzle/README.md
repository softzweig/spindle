# @softzweig/spindle-drizzle

Drizzle-backed repositories for `@softzweig/spindle-core`. The base class
targets a small structural `DrizzleDatabase` port rather than a concrete
drizzle type, so any drizzle driver can back it. Postgres and SQLite
bindings are included.

Both `@softzweig/spindle-core` and `drizzle-orm` are peer dependencies, so install
them alongside this package. Core has to be a single copy because it owns the
`TRANSACTION_EXECUTOR` symbol and the error classes the repositories share; drizzle
has to be a single copy so the schema helpers and the repositories agree on column
and SQL types. The tested ranges are in `peerDependencies`.

## Usage

Extend `AbstractDrizzleRepository` and supply the table, the two mappers and how ids
become a filter. The column map used to translate filters is derived from the table.

```ts
import {
  AbstractDrizzleRepository,
  type DrizzleDatabase,
  type DrizzleFilterValue,
} from "@softzweig/spindle-drizzle";
import type { EntityFilter, EntityId, EntityInsert } from "@softzweig/spindle-core/repository";
import { assets } from "./schema.js";

type Asset = typeof assets.$inferInsert;
type AssetFilter = EntityFilter<Asset, DrizzleFilterValue>;

export class AssetRepository extends AbstractDrizzleRepository<typeof assets, Asset, AssetFilter> {
  constructor(db: DrizzleDatabase) {
    // Pages by the row id by default; pass { orderBy } to declare another default order.
    super(db, assets);
  }

  protected toDto(row: typeof assets.$inferSelect): Asset {
    return { id: row.id, key: row.key, size: row.size };
  }

  protected toRow(dto: Readonly<Partial<EntityInsert<Asset>>>): Partial<Asset> {
    return { key: dto.key, size: dto.size };
  }

  idFilter(ids: readonly EntityId<Asset>[]): AssetFilter {
    return { id: [...ids] };
  }
}
```

The base class implements `findMany`, `insert`, `patchWhere`, `deleteWhere` and
`count` through drizzle. `findOne`, `findById`, `findByIds`, `patch`, `delete`,
`exists`, `paginate` and `transaction` come from `AbstractRepository`.

The table is the first generic and the entity defaults to its row type, so an
identity repository needs only name the table; a repository that maps rows to a
domain entity names both. Each repository can narrow or extend its filter through
the third generic, which defaults to `EntityFilter<TEntity, DrizzleFilterValue>`
so identity repositories need no filter wiring. The dialect factories accept the same generic,
for example `PostgresRepository.of<typeof assets, SizeFilter>(db, assets)`. Override
`idFilter` when the filter carries required fields beyond `id`.

For identity-mapped tables (i.e. entity <=> table), use the dialect helpers:

```ts
import { PostgresRepository } from "@softzweig/spindle-drizzle/pg-core";
import { SqliteRepository } from "@softzweig/spindle-drizzle/sqlite-core";

const assets = PostgresRepository.of(db, assetsTable);
```

`of` also takes an options object with a default `orderBy`, so a repository whose pages
should walk newest first declares that once:

```ts
const newest = PostgresRepository.of(db, assetsTable, { orderBy: { createdAt: "desc" } });
```

Without one the repository pages by the row id and the entity is the table's own row. A
repository of a narrower entity names it explicitly:
`PostgresRepository.of<typeof assets, AssetFilter, Asset>(db, assets)`.

An identity repository takes the table's `$inferInsert` shape, so a column the database
generates, a serial id or a `defaultNow()` timestamp, can be left out of `insert` and comes
back filled from the returned row. A repository that maps rows to a domain entity keeps the
entity's own insert shape instead.

## Pagination

`paginate` returns one page and the opaque token that continues it. A request names the
`where` clause, the `limit`, the `cursor` and, when it differs from the repository's default
order, the `orderBy`:

```ts
const page = await assets.paginate({ where: { size: 20 }, limit: 20, orderBy: { key: "asc" } });
const next = await assets.paginate({
  where: { size: 20 },
  limit: 20,
  orderBy: { key: "asc" },
  cursor: page.nextCursor ?? undefined,
});
```

A repository's default order is passed to `super` (or to `of`) as `{ orderBy }`, which is
what an adapter wants when one order should apply unless a request says otherwise:

```ts
import { AbstractDrizzleRepository, type DrizzleDatabase } from "@softzweig/spindle-drizzle";

class NewestAssets extends AbstractDrizzleRepository<typeof assets, Asset, AssetFilter> {
  constructor(db: DrizzleDatabase) {
    // Orders by createdAt, newest first, with the id breaking ties.
    super(db, assets, { orderBy: { createdAt: "desc" } });
  }
}
```

Every `orderBy` key must name a column of the table. Keys apply in the order they are given,
and the `id` is appended as the tie-breaker with the direction of the last key unless the
order names it. The `order by` and the keyset `where` are derived from the resolved order,
so a page resumes after its last row instead of skipping or repeating rows that share a
leading key. The cursor is an opaque token carrying the resolved order and the last row's
sort values; a token replayed with a different order is rejected. An `orderBy` key without a
column, a malformed token and a token replayed with another order throw
`SpindlePaginationError`, a `TypeError` a transport can remap to a client error. `nextCursor`
is `null` on the last page. The repository asks the database for one row more than the page
holds, which is what tells a full page from the last one without a count.

This package runs the same repository contract as `@softzweig/spindle-memory`
(`packages/core/test/contract`) against PGlite and libSQL, so the adapters stay
interchangeable: the same call returns the same result, transactions included.

## Full-text search

`PostgresRepository.search` runs a ranked PostgreSQL full-text search and pages the
matches with the same opaque cursor format as `paginate`:

```ts
import { PostgresRepository, buildSearchVector } from "@softzweig/spindle-drizzle/pg-core";

const locations = PostgresRepository.of(db, locationsTable);

const page = await locations.search({
  where: { organizationId },
  query: "hamburg depot",
  vector: (t) => buildSearchVector([t.name, t.formattedAddress]),
  limit: 25,
  cursor,
});
```

The query is split into Unicode letter and number tokens. Every token is matched as a prefix
and combined with AND, so punctuation, quotes and `tsquery` operators in user input are
treated as text instead of syntax. An empty or punctuation-only query returns an empty page
without querying. Existing repository `where` filters are applied alongside the search
predicate.

Matches are ranked with `ts_rank`, ordered by relevance descending and then `id` ascending.
The cursor carries the relevance score and id under the fixed logical order
`[["$search.relevance", "desc"], ["id", "asc"]]`; replaying it with another order throws
`SpindlePaginationError`. As with `paginate`, callers reset the cursor when they change the
query or filters. Returned entities do not gain or lose fields, including fields named `rank`
or `relevance`, which the internal ranking stays separate from.

`buildSearchVector` is optional. `vector` may return any Drizzle `SQL` expression or an
existing `tsvector` column, and the repository runs the search on its current database handle
so it participates in `transaction`.

### Search vectors

`buildSearchVector` builds a weighted `tsvector` expression. Implicit weighting assigns A
through D by position, for up to four fields:

```ts
buildSearchVector([locations.name, locations.formattedAddress, locations.description]);
```

Explicit weighting groups fields under the weight they receive:

```ts
buildSearchVector({
  A: [locations.name, locations.reference],
  B: [locations.formattedAddress],
  C: [locations.description],
});
```

Nullable fields are coalesced to an empty string. The text search configuration defaults to
`simple` and can be overridden for both the builder and `search`:

```ts
const page = await locations.search({
  query: "hamburg depot",
  config: "english",
  vector: (t, config) => buildSearchVector([t.name, t.formattedAddress], { config }),
  limit: 25,
});
```

The vector expression embeds the configuration as a constant with no bind parameters, and
column fields are referenced by their bare column name. The same builder call can therefore
be used directly in a Drizzle GIN expression index definition and is recognized by a `search`
using the same vector and configuration:

```ts
import { index, pgTable, text } from "drizzle-orm/pg-core";

const locations = pgTable(
  "locations",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    formattedAddress: text("formatted_address"),
    description: text("description"),
  },
  (t) => [
    index("locations_search_idx").using(
      "gin",
      buildSearchVector([t.name, t.formattedAddress, t.description]),
    ),
  ],
);
```

The same expression can define a stored generated `tsvector` column with
`.generatedAlwaysAs()`. Search can use and index the generated column directly, and PostgreSQL
keeps it in sync on every write:

```ts
import { type SQL } from "drizzle-orm";
import { customType, index, pgTable, text } from "drizzle-orm/pg-core";

const tsvector = customType<{ data: string; driverData: string }>({
  dataType: () => "tsvector",
});

const locations = pgTable(
  "locations",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    formattedAddress: text("formatted_address"),
    description: text("description"),
    searchVector: tsvector("search_vector").generatedAlwaysAs(
      (): SQL =>
        buildSearchVector([locations.name, locations.formattedAddress, locations.description]),
    ),
  },
  (t) => [index("locations_search_idx").using("gin", t.searchVector)],
);

const page = await locationsRepository.search({
  query: "hamburg depot",
  vector: (t) => t.searchVector,
  limit: 25,
});
```

## Transactions

`transaction` runs the callback against a copy of the repository bound to the
transaction handle, and hands it a `DrizzleContext` so services can tell
whether they are inside one:

```ts
await assets.transaction(async (context) => {
  await otherRepository.withContext(context).patch(id, patch);
});
```

`context.isInTransaction` is `true` and `context.db` is the transaction handle.
`withContext` is how a second repository joins the same transaction.

`createDrizzleAdapters(db, repositories)` wires a repository map and a generic
transaction runner. Each repository in the map is rebound to the transaction
context, and a nested call nests on the handle already in play.

## Merging JSON

`PostgresRepository.patch` and `patchWhere` can merge into `jsonb` and `json` columns
instead of replacing their whole value. Wrap the field you want to merge with
`mergeJson(...)`:

```ts
// metadata is currently { theme: "light", flags: ["draft"] }
await documents.patch(id, {
  metadata: mergeJson({ theme: "dark" }),
});
// metadata is now { theme: "dark", flags: ["draft"] }
```

The merge runs inside the `UPDATE`, so it reads the latest value stored in the row. Two
concurrent patches that update different keys both survive instead of the second overwriting
the first.

`mergeJson` can also wrap the whole patch when updating several columns at once:

```ts
await documents.patch(
  id,
  mergeJson({
    title: "Final", // regular columns are set normally
    metadata: mergeJson({ theme: "dark" }), // merged into the existing object
  }),
);
```

Only objects wrapped in `mergeJson` are merged. Plain objects replace the existing value at
their path, even when the whole patch is wrapped:

```ts
await documents.patch(id, mergeJson({ metadata: { theme: "dark" } }));
// metadata becomes { theme: "dark" }
```

A merge is shallow by default: the patch's top-level keys overwrite the matching keys in
the column, and a nested object replaces the existing value at that key. Wrap a nested
object as well when it should be merged too:

```ts
// metadata = { profile: { name: "Ada", tags: ["math"] } }
await documents.patch(id, {
  metadata: mergeJson({
    profile: mergeJson({ name: "Grace" }),
  }),
});
// profile is now { name: "Grace", tags: ["math"] }
```

A nested `mergeJson` still merges with the existing value at its path when its parent plain
object is replaced:

```ts
// metadata = { profile: { name: "Ada", shortcuts: { save: ["S"], "new.event": ["Ctrl+N"] } } }
await documents.patch(id, {
  metadata: mergeJson({
    profile: {
      shortcuts: mergeJson({ "new.event": ["N"] }),
    },
  }),
});
// metadata keeps its other keys. profile is replaced with { shortcuts: ... },
// and shortcuts keeps its other keys: { save: ["S"], "new.event": ["N"] }
```

Pass `{ depth }` to a `mergeJson` to merge plain object levels beneath it without wrapping
each one. The default is `1`; `Infinity` merges as deep as the patch goes. Nested
`mergeJson` wrappers always merge their own object:

```ts
await documents.patch(id, {
  metadata: mergeJson({ profile: { name: "Grace" } }, { depth: 2 }),
});
```

Merging works on both `jsonb` and `json` columns. A `json` column is converted to `jsonb`
for the merge and back again, so its formatting and key order follow PostgreSQL's `jsonb`
rules. TypeScript checks each patch against the column's `$type` shape. Merges run on the
repository's current database handle, so they participate in `transaction`.

A `null` or otherwise non-object current value is treated as `{}` before merging.

- `mergeJson` accepts objects only. Wrapping `null`, an array or a scalar throws
  `TypeError`; patch the field directly to replace it.
- Arrays, `null` and scalar values inside a merge replace the stored value as a whole.
  Arrays are never merged or appended.
- `mergeJson` cannot appear inside an array; doing so throws `TypeError`.
- `undefined` properties are ignored at every level.
- Circular objects, `bigint` and other values that cannot be serialized as JSON throw
  `TypeError` before the query runs.

## Filters

Filter keys are entity property names and are resolved through the table
columns. A scalar becomes `=`, an array becomes `in (...)`, `null` becomes
`is null`, and an unknown property throws a `TypeError` instead of silently
widening the query.

A value can also be a condition, which compares the property by an operator instead of
equality. The helpers wrap drizzle's own operators, so the clause is the one the driver
defines and no dialect is reimplemented here:

```ts
import { between, ilike, isNotNull } from "@softzweig/spindle-drizzle";

await assets.findMany({
  key: ilike("%.png"),
  size: between(1, 10),
  note: isNotNull(),
});
```

| Helper                    | Clause                         |
| ------------------------- | ------------------------------ |
| `eq(v)`, `ne(v)`          | `=`, `<>`                      |
| `gt(v)`, `gte(v)`         | `>`, `>=`                      |
| `lt(v)`, `lte(v)`         | `<`, `<=`                      |
| `between(a, b)`           | `between a and b`              |
| `notBetween(a, b)`        | `not between a and b`          |
| `like(p)`, `notLike(p)`   | `like`, `not like`             |
| `ilike(p)`, `notIlike(p)` | `ilike`, `not ilike`, Postgres |
| `oneOf(vs)`, `noneOf(vs)` | `in (...)`, `not in (...)`     |
| `isNotNull()`             | `is not null`                  |

A `null` value already covers `is null`. Every helper comes from the package root, the flat
surface drizzle uses for its own operators. `ilike` and `notIlike` are Postgres only: SQLite
rejects them, and its `like` is already case insensitive for ASCII.

Conditions compose. `and(...)` and `or(...)` take conditions and apply them to the same
column, so one key can express several operators:

```ts
await assets.findMany({ key: or(ilike("%.png"), like("%.jpg")) });
// ... where ("key" ilike $1 or "key" like $2)
```

Anything the helpers do not cover is `condition(...)` with any drizzle expression, for
example a cast on the column before comparing it. A raw `SQL` value still works too, and
keeps meaning the right-hand side of `=`.

A condition applies wherever a filter does: `paginate` (the page `where` included),
`count`, `findOne`, `exists`, `patchWhere` and `deleteWhere`, since all of them translate
the filter through the same `where`. Operators are a drizzle feature, so the shared
repository contract stays equality only and `@softzweig/spindle-memory` does not implement
them.

## Constraint failures

A write that breaks a constraint throws `RepositoryError` instead of the driver's own
error, so a caller branches on `code` and a service can map it without parsing messages:

| Constraint                                                                                                                                       | Code            |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------- |
| Unique index or primary key (`23505`, `SQLITE_CONSTRAINT_UNIQUE`, `SQLITE_CONSTRAINT_PRIMARYKEY`)                                                | `conflict`      |
| Not null, foreign key, check (`23502`, `23503`, `23514`, `SQLITE_CONSTRAINT_NOTNULL`, `SQLITE_CONSTRAINT_FOREIGNKEY`, `SQLITE_CONSTRAINT_CHECK`) | `invalid_input` |

The message is the one the driver wrote, and `details.driverCode` keeps its code. Anything
else, a lost connection or a deadlock, is rethrown untouched with its original stack, so an
unusual failure is never flattened into `unknown`. The mapping is exported as
`toRepositoryError` when a custom statement needs the same treatment.
