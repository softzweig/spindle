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
import { PostgresRepository, buildSearchSubject } from "@softzweig/spindle-drizzle/pg-core";

const locations = PostgresRepository.of(db, locationsTable);

const page = await locations.search({
  where: { organizationId },
  query: "hamburg depot",
  subject: (t) => buildSearchSubject([t.name, t.formattedAddress]),
  limit: 25,
  cursor,
});
```

The query is split into Unicode letter and number tokens. Every token is matched as a prefix
and combined with AND, so punctuation, quotes and `tsquery` operators in user input are
treated as text instead of syntax. An empty or punctuation-only query returns an empty page
without querying. Existing repository `where` filters are applied alongside the search
predicate.

Matches are ranked with `ts_rank`, ordered by relevance descending. Relevance always
prevails: `orderBy`, or the repository's default order when omitted, only breaks ties
between equally relevant matches, with `id` as the final tie-breaker. The cursor carries the
relevance score followed by the order's sort values, under a logical order that starts with
`["$search.relevance.<mode>", "desc"]`, for example `["$search.relevance.prefix", "desc"]`;
the key carries the mode, so replaying a token with another mode or `orderBy` throws
`SpindlePaginationError`. As with `paginate`, callers reset the cursor when they change the
query, filters or order. Returned entities do not gain or lose fields, including fields named
`rank` or `relevance`, which the internal ranking stays separate from.

Three modes are available. Prefix search (the default, described below) is the right choice
for long content: its GIN `tsvector` index cost does not grow with the length of the matched
text. Contains matching finds literal substrings of any token length, for short fields such
as names, addresses and references; see [Contains matching](#contains-matching). Fuzzy
matching adds typo tolerance for short fields, and works best when the query is selective;
see [Fuzzy matching](#fuzzy-matching) and the
[performance notes](#performance-and-when-to-use-contains-and-fuzzy-search) before pointing
either text mode at long content.

`buildSearchSubject` is optional: `subject` accepts a subject, any Drizzle `SQL` expression
or an existing `tsvector` or text column, and the repository runs the search on its current
database handle so it participates in `transaction`.

### Search subjects

`buildSearchSubject` builds one search subject from weighted fields: the common input for
every search mode and for matching GIN indexes. A subject exposes two expressions, each built
lazily on first use and memoized: `vector()` for prefix search and `text()` for contains and
fuzzy search. Implicit weighting assigns A through D by position, for up to four fields:

```ts
buildSearchSubject([locations.name, locations.formattedAddress, locations.description]);
```

Explicit weighting groups fields under the weight they receive:

```ts
buildSearchSubject({
  A: [locations.name, locations.reference],
  B: [locations.formattedAddress],
  C: [locations.description],
});
```

For callers that need a single expression, `buildSearchVector(fields, options)` and
`buildSearchText(fields)` remain as helpers returning `subject.vector()` and `subject.text()`.
Nullable fields are coalesced to an empty string. The text search configuration defaults to
`simple`; a subject carries it for both its vector expression and prefix queries:

```ts
const page = await locations.search({
  query: "hamburg depot",
  subject: buildSearchSubject([locations.name, locations.formattedAddress], {
    config: "english",
  }),
  limit: 25,
});
```

The vector expression embeds the configuration as a constant with no bind parameters, and
column fields are referenced by their bare column name. The same subject can therefore be
used directly in a Drizzle GIN expression index definition and is recognized by a `search`
using it:

```ts
import { pgTable, text } from "drizzle-orm/pg-core";
import { buildSearchSubject, searchVectorIndex } from "@softzweig/spindle-drizzle/pg-core";

const locations = pgTable(
  "locations",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    formattedAddress: text("formatted_address"),
    description: text("description"),
  },
  (t) => [
    searchVectorIndex(
      "locations_search_idx",
      buildSearchSubject([t.name, t.formattedAddress, t.description]),
    ),
  ],
);
```

The same expression can define a stored generated `tsvector` column with
`.generatedAlwaysAs()`. Search can use and index the generated column directly, and PostgreSQL
keeps it in sync on every write:

```ts
import { type SQL, sql } from "drizzle-orm";
import { customType, pgTable, text } from "drizzle-orm/pg-core";
import { buildSearchSubject, searchVectorIndex } from "@softzweig/spindle-drizzle/pg-core";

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
        buildSearchSubject([
          locations.name,
          locations.formattedAddress,
          locations.description,
        ]).vector(),
    ),
  },
  (t) => [searchVectorIndex("locations_search_idx", sql`(${t.searchVector})`)],
);

const page = await locationsRepository.search({
  query: "hamburg depot",
  subject: (t) => t.searchVector,
  limit: 25,
});
```

The index helpers accept a subject or a raw column or SQL expression: `searchVectorIndex`
uses the subject's `vector()` expression and `searchTextIndex` its `text()` expression.

### Reusing one subject for indexes and search

When the same fields define a GIN index and answer `search` requests, declare them once with
`createSearchSubject`. The table module imports the factory to build its index expressions,
and the repository passes it as `subject`:

```ts
import { createSearchSubject } from "@softzweig/spindle-drizzle/pg-core";

export const locationSearch = createSearchSubject<"name" | "formattedAddress" | "description">(
  (t) => ({
    A: [t.name],
    B: [t.formattedAddress],
    C: [t.description],
  }),
);
```

The type argument names the columns the factory reads: the column key union above, a
`SearchColumns<...>` map type, or a hoisted columns constant
(`createSearchSubject<typeof locationColumns>`). It cannot be the table type: the table
module depends on the factory for its index definitions, so a type argument derived from the
table is circular, and at index time only the columns exist.

```ts
import { pgTable, text } from "drizzle-orm/pg-core";
import { searchTextIndex, searchVectorIndex } from "@softzweig/spindle-drizzle/pg-core";
import { locationSearch } from "./search.js";

export const locations = pgTable(
  "locations",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    formattedAddress: text("formatted_address"),
    description: text("description"),
  },
  (t) => [
    searchVectorIndex("locations_search_idx", locationSearch(t)),
    searchTextIndex("locations_search_trgm_idx", locationSearch(t)),
  ],
);
```

```ts
const page = await locationsRepository.search({
  query: "hamburg depot",
  subject: locationSearch,
  limit: 25,
});
```

Index declarations call the factory with the columns only, so their subjects use the default
`simple` configuration. A request with a custom `config` passes it through to the factory;
declare the index with the same configuration, `locationSearch(t, "english")`, so the
expressions match. `createSearchSubject` returns a `SearchSubjectFactory`, which is the
callback type the index helpers and `search` accept; `SearchColumns` names the columns a
factory reads, and building a factory by hand with `buildSearchSubject` and
`SearchSubjectFactory` remains possible.

### Contains matching

Contains matching returns rows whose text contains every query token as a case-insensitive
substring. Unlike prefix search it matches anywhere inside a word, so `"depot 42"` finds
`"Hauptdepot 42"`, and tokens shorter than three characters such as `"42"` are matched
instead of dropped. It is opt-in per request: pass `mode: "contains"` and a `subject`:

```ts
import { PostgresRepository, buildSearchSubject } from "@softzweig/spindle-drizzle/pg-core";

const locations = PostgresRepository.of(db, locationsTable);

const page = await locations.search({
  where: { organizationId },
  query: "depot 42",
  subject: (t) => buildSearchSubject([t.name, t.formattedAddress]),
  mode: "contains",
  limit: 25,
  cursor,
});
```

`where`, `limit`, `cursor` and the returned page work as they do for prefix search; a
`SearchSubject` carries the fields contains and fuzzy rank by, so `weights` is optional.

#### How contains matching works

`query` is tokenized like prefix search: Unicode letters and numbers, lowercased. Every
token must appear literally in the text target, combined with AND. Matching is
case-insensitive and exact about spelling: `"Baustoffunion"` contains `"stoffunion"` and
`"union"`, but `"Baustofunion"` does not match (use [Fuzzy matching](#fuzzy-matching) for
typos). Tokens of any length participate, so house numbers and short codes are kept. An
empty or punctuation-only query returns an empty page without querying.

Contains matching needs no `pg_trgm` functions; the extension is only required for the
trigram GIN index that accelerates substring checks. The same `searchTextIndex` index over
the subject's `text()` expression also serves fuzzy matching, so one index covers both modes
(see [Indexing](#indexing)).

#### Contains ranking and weights

Contains relevance is the average per-token weighted literal field coverage across the A to
D fields a `SearchSubject` carries: a field that contains the token literally contributes
its factor (A 1.0, B 0.4, C 0.2, D 0.1), fields without the token contribute nothing, and
scores are normalized by the sum of the factors so a match in every field scores 1. Pass
`weights` to rank across the original columns when `subject` is a column or custom
expression; it overrides the weights a subject carries. Weights rank matches without
restricting which fields match. Without weighted fields every match scores 1, so only
`orderBy` and the `id` tie-breaker order the matches. The subject and `weights` examples under
[Search targets and custom weights](#search-targets-and-custom-weights) apply to contains and
fuzzy requests alike.

### Fuzzy matching

Prefix search matches from the beginning of a word and is exact about spelling. Fuzzy
matching trades that exactness for typo tolerance: built on PostgreSQL's `pg_trgm`
extension, it finds words anywhere in the text by substring or similarity, so `"union"`
matches `"Baustoffunion"` and `"Baustofunion"` matches it too. For literal substring
matching without typo tolerance, use [Contains matching](#contains-matching). The extension
and the trigram index that keeps fuzzy search fast are covered in [Indexing](#indexing)
below.

Fuzzy matching is meant for short fields and selective queries; see
[Performance and when to use contains and fuzzy search](#performance-and-when-to-use-contains-and-fuzzy-search)
for the measurements and limits before applying it to long content.

> Warning (!): fuzzy matching is inperformant compared to the other modes. It works `~500ms` up until
> a tested row count of 1M rows, but is dependent fully on the complexity of the weights and the
> length of the content. For body search, prefer `prefix` mode.

Fuzzy matching is opt-in per request: pass `mode: "fuzzy"` and a `subject`:

```ts
import { PostgresRepository, buildSearchSubject } from "@softzweig/spindle-drizzle/pg-core";

const locations = PostgresRepository.of(db, locationsTable);

const page = await locations.search({
  where: { organizationId },
  query: "union",
  subject: (t) => buildSearchSubject([t.name, t.formattedAddress]),
  mode: "fuzzy",
  limit: 25,
  cursor,
});
```

`where`, `limit`, `cursor` and the returned page work as they do for prefix search. Text
search configurations (`config`) do not apply to trigram matching.

#### How matching works

Fuzzy search tokenizes `query` the same way as prefix search: Unicode letters and numbers,
lowercased. Every token must match, combined with AND. A token matches when it appears
anywhere in the text as a case-insensitive substring, or when its `pg_trgm` word similarity
against the text reaches PostgreSQL's `pg_trgm.word_similarity_threshold` (0.6 by default).
Repository `where` filters apply alongside the match.

Tokens shorter than three characters are ignored, because `pg_trgm` indexes trigrams and
those need at least three characters. A query that is empty, punctuation only or made only
of short tokens returns an empty page without querying the database.

#### Ranking and weights

Matches are ordered by relevance, highest first; `orderBy`, or the repository's default
order, and then `id` break ties. Relevance is the average per-token score, weighted across
the ranked fields. A token that
occurs literally in the searched text as a case-insensitive substring is scored from literal
field coverage instead of similarity: each weighted field that contains the token literally
contributes its field factor (A 1.0, B 0.4, C 0.2, D 0.1), fields without the token
contribute nothing, and `word_similarity` is not called for that token. When the token does
not occur literally, each field is scored by `word_similarity` times its factor. Scores are
normalized by the sum of the field factors, so a literal match in every field scores 1 and a
fuzzy match in every field scores up to 1. When no weighted fields are known, for example a
plain text column searched without `weights`, the score is the average per-token score
against the whole text: 1 for a literal occurrence and `word_similarity` otherwise.

Weights affect ranking only. Every field still participates in matching, so a match in a
lower-weighted field is returned, just ranked below an equally good match in a
higher-weighted field. Paging works like prefix search: the response returns a `nextCursor`
with the same cursor format and validation, and callers reset it when `query`, `where`, the
weights or the order change.

A subject's `text()` concatenates its fields with spaces, coalescing null values to empty
strings, and the subject keeps the same weights `vector()` applies. Implicit weighting gives A
through D by position, for up to four fields:

```ts
const subject = (t: typeof locationsTable) => buildSearchSubject([t.name, t.formattedAddress]);
```

Here `name` gets weight A and `formattedAddress` weight B, so a `name` match ranks above a
`formattedAddress` match. Pass the function as `subject` in the request. Explicit weighting
groups fields under the weight they receive, for example a post title before its content:

```ts
const subject = (t: typeof postsTable) => buildSearchSubject({ A: [t.title], C: [t.content] });
```

### Search targets and custom weights

`subject` accepts a `SearchSubject`, a column, any Drizzle `SQL` expression, or a callback
receiving the table, for every mode. A subject carries the weighted fields ranking uses. A
column or custom SQL expression is ranked as one text, so pass `weights` to rank across the
original columns instead. `weights` takes an implicit or explicit field list, or a callback
receiving the table, and overrides the weights a subject carries. Matching and ranking are
independent: `subject` decides what is matched, `weights` decides how the fields are scored.

For large tables, store the concatenation in a generated column, so index checks read the
stored text instead of recomputing the expression for every candidate row. The generated
column expression provides the text for contains and fuzzy requests; the request's `weights`
pick the fields that rank and how strongly:

```ts
import { type SQL } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";
import { buildSearchText, searchTextIndex } from "@softzweig/spindle-drizzle/pg-core";

const locationsTable = pgTable(
  "locations",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    formattedAddress: text("formatted_address"),
    description: text("description"),
    searchText: text("search_text").generatedAlwaysAs(
      (): SQL =>
        buildSearchText([
          locationsTable.name,
          locationsTable.formattedAddress,
          locationsTable.description,
        ]),
    ),
  },
  (t) => [searchTextIndex("locations_search_trgm_idx", t.searchText)],
);

const page = await locations.search({
  query: "union",
  subject: (t) => t.searchText,
  weights: (t) => ({ A: [t.name], C: [t.description] }),
  mode: "contains",
  limit: 25,
});
```

Without a generated column, build a subject directly: its `text()` expression references
columns by bare name, so the same subject works in a GIN expression index and as the request
`subject`. Because the subject carries its own weights, ranking needs no `weights` option:

```ts
const locationsTable = pgTable(
  "locations",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    formattedAddress: text("formatted_address"),
  },
  (t) => [
    searchTextIndex("locations_search_trgm_idx", buildSearchSubject([t.name, t.formattedAddress])),
  ],
);
```

### Indexing

Contains and fuzzy matching share the same `searchTextIndex` GIN index over the subject's
`text()` expression or a text column: `gin_trgm_ops` accelerates both the substring checks in
contains mode and the word similarity check in fuzzy mode. `searchTextIndex` creates that
index for a subject, text expression or text column, while `searchVectorIndex` creates a GIN
index for a subject, `tsvector` expression or `sql`-wrapped tsvector column. Fuzzy matching
requires the PostgreSQL `pg_trgm` extension; contains matching works without it, but the
trigram index needs the extension for either mode. Spindle does not create extensions or
indexes; add them in your migrations, for example `create extension if not exists pg_trgm`.

For the planner to use the trigram index, the indexed expression must match the request's
text expression: index the generated column the request reads, or the exact subject the
request uses. When `subject` is custom SQL, build the index over that same expression.

Ranking still reads the fields of matching rows, but a token that occurs literally is scored
from field coverage checks without calling `word_similarity`. Weights only affect ranking,
never the indexed text expression.

### Performance and when to use contains and fuzzy search

Prefer prefix search for long content. Prefix matching works on indexed `tsvector` tokens,
so its cost tracks the number of matching rows, not the length of the text. Contains
matching reads the text for every candidate row and checks each token as a substring, so its
cost grows with text length; fuzzy matching additionally evaluates `word_similarity`, whose
cost grows with text length too. `pg_trgm` selectivity estimates are coarse, so on broad
queries over long columns the planner tends to choose a sequential scan and evaluates the
substring or similarity checks for every row.

Keep contains and fuzzy matching for short fields (names, addresses, references, tags,
codes, titles) and for selective queries, where the estimated number of matching rows is
low: a rare token, an infix fragment, a typo lookup or a query narrowed by a `where` filter.
Contains matching is the cheaper of the two and keeps numeric tokens such as house numbers;
fuzzy matching adds typo tolerance. Use either with caution on long columns and common
tokens that match a large fraction of the table. When long content needs typo tolerance,
match it with prefix search and keep fuzzy matching on the short fields, or rank by the
short fields with `weights`.

Measured with the bundled benchmark script
(`pnpm --filter @softzweig/spindle-drizzle bench:search -- --rows 10000 --runs 3`) on PGlite
(PostgreSQL compiled to WebAssembly, so absolute values are higher than a native server;
read the differences between scenarios) with GIN indexes for all modes and `limit: 25`.

Posts, 10,000 rows (title and ~300 character body):

| Scenario                                | Prefix | Contains |  Fuzzy |
| --------------------------------------- | -----: | -------: | -----: |
| Broad query `logistik hamburg`          | 4.3 ms |    59 ms | 396 ms |
| Rare token `nordwindhafen`              | 0.9 ms |   1.6 ms |  11 ms |
| Infix `windhafen` / typo `nordwindhafe` |      - |   1.5 ms |  11 ms |
| Broad query with typo `logistk hamburg` |      - |        - | 824 ms |

Places, 10,000 rows (name, address and ~100 character description):

| Scenario                                 | Prefix | Contains |  Fuzzy |
| ---------------------------------------- | -----: | -------: | -----: |
| `hamburg` (17% of rows match)            | 3.1 ms |   7.0 ms | 157 ms |
| `hamburg depot` (8% of rows match)       | 2.5 ms |   7.0 ms | 177 ms |
| `baustoffunion` (0.2% of rows match)     |      - |   1.2 ms | 4.6 ms |
| Infix `stoffunion` (0.2% of rows match)  |      - |   1.1 ms |      - |
| Numeric token `42`                       |      - |  13.4 ms |      - |
| `hamburg`, filtered to one organization  |      - |   3.7 ms |  18 ms |
| Typo `baustofunion` (0.2% of rows match) |      - |        - | 5.9 ms |

The main difference is the similarity arm: on the 10,000-row posts fixture, the broad
fuzzy query takes 396 ms against 59 ms for contains and 4.3 ms for prefix, while a broad
query whose tokens match only by similarity takes 824 ms. Contains matching stays a small
multiple of prefix search on short fields, and remains cheap for infix fragments and short
numeric tokens where the trigram index cannot use a two-character pattern.

Larger scale, measured with the bundled benchmark script
(`pnpm --filter @softzweig/spindle-drizzle bench:search -- --rows 1000000 --tables places --runs 1`),
which seeds generated search columns and GIN indexes in PGlite:

| Scenario (1,000,000 places)               | Prefix | Contains |  Fuzzy |
| ----------------------------------------- | -----: | -------: | -----: |
| `hamburg` (17% of rows match)             | 372 ms |   722 ms | 1.08 s |
| `hamburg depot` (8% of rows match)        | 278 ms |   708 ms | 2.24 s |
| `hamburg`, filtered to one organization   |      - |   399 ms | 424 ms |
| `baustoffunion` (0.2% of rows match)      |      - |    27 ms |  46 ms |
| Infix `stoffunion` (0.2% of rows match)   |      - |    12 ms |      - |
| Numeric token `42`                        |      - |   1.27 s |      - |
| `baustofunion` (typo, 0.2% of rows match) |      - |        - | 140 ms |

Where the query is selective enough, the planner serves the trigram GIN index (selective
contains queries and the fuzzy plans use it); the 1M `42` query has no trigrams to index, so
it scans the table, and broad queries over long content may also choose a sequential scan.
Even with the index the heap has to be read and scored for every candidate row. PGlite runs
in WebAssembly, which is several times slower than a native server: on the same 1M-row
fixture in native PostgreSQL 18, `hamburg depot` takes 484 ms with weighted fuzzy ranking,
and selective fuzzy queries take 25 to 89 ms. The script is meant for comparing scenarios
and catching regressions; use `--json` for machine-readable lines and `--tables` or
`--filter` to narrow a run.

> This was tested on my (@vinznt's) desktop 01/01/2027 with following specs:
> Ryzen 9 9950 X3D, 64GB DDR5-6000, ROG CROSSHAIR X870E Hero

### Request reference

| Field     | Required | Description                                                                                                                             |
| --------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `query`   | yes      | The user search string; tokenized and lowercased before it reaches SQL.                                                                 |
| `subject` | yes      | A `SearchSubject`, column, Drizzle `SQL` expression or `(table, config) => ...` callback; subjects answer both `vector()` and `text()`. |
| `mode`    | no       | `"prefix"` (default) for tokenized full-text search, `"contains"` for substrings, or `"fuzzy"` for typo-tolerant trigram matching.      |
| `config`  | no       | Text search configuration for prefix search; `simple` when omitted. A subject carries its own configuration.                            |
| `weights` | no       | Weighted fields for contains and fuzzy ranking (or a `(table) => ...` callback); overrides the fields a subject carries.                |

Requests also carry the usual page request fields: `limit` (required), and the optional
`orderBy`, `where` filter and `cursor`.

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
