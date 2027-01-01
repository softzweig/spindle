import {
  type Entity,
  type EntityFilter,
  type EntityId,
  type EntityInsert,
  type LogicalOrder,
  type OrderBy,
  type Page,
  type PageRequest,
  RepositoryError,
  resolveOrder,
  SpindlePaginationError,
} from "@softzweig/spindle-core/repository";
import {
  and,
  Column,
  getTableColumns,
  type InferInsertModel,
  type InferSelectModel,
  is,
  SQL,
  sql,
} from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { DrizzleFilterValue } from "../filter.js";
import {
  AbstractDrizzleRepository,
  type DrizzleDatabase,
  type DrizzleRepositoryOptions,
  type RowEntity,
} from "../repository.js";
import { keysetAfter, orderOf, type ProjectingSelect, sortsOf } from "../sql-pagination.js";
import {
  containsMergeJson,
  isJsonColumn,
  isJsonObject,
  isMergeJson,
  type JsonPatch,
  type MergeJsonOptions,
  mergeJsonExpression,
} from "./json.js";
import {
  buildSearchVector,
  DEFAULT_SEARCH_CONFIG,
  fuzzySearchTokens,
  type SearchVectorInput,
  type SearchVectorPart,
  searchRankingParts,
  searchTokens,
  searchWeightFactor,
  toTsQuery,
} from "./search.js";

type PatchValueInput = Readonly<{
  property: string;
  value: unknown;
  options?: MergeJsonOptions;
}>;

type WeightedSimilarityInput = Readonly<{
  tokens: readonly string[];
  parts: readonly SearchVectorPart[];
  textSql: SQL;
}>;

type WeightedTokenScoreInput = Readonly<{
  token: string;
  parts: readonly SearchVectorPart[];
  textSql: SQL;
}>;

type PostgresIdentityFilter<TTable extends PgTable> = EntityFilter<
  RowEntity<TTable>,
  DrizzleFilterValue
>;

/** The ranked search modes a request selects. */
export type SearchMode = (typeof SearchMode)[keyof typeof SearchMode];

export const SearchMode = Object.freeze({
  PREFIX: "prefix",
  CONTAINS: "contains",
  FUZZY: "fuzzy",
});

const SEARCH_MODES = Object.freeze(Object.values(SearchMode));

/** A resolved search vector: a callback receiving the table and config, or an expression. */
export type SearchVector<TTable extends PgTable = PgTable> =
  | Column
  | SQL
  | ((table: TTable, config: string) => Column | SQL);

/** A search text expression: a callback receiving the table, a column or a SQL expression. */
export type SearchText<TTable extends PgTable = PgTable> =
  | Column
  | SQL
  | ((table: TTable) => Column | SQL);

/** Weighted fields contains and fuzzy ranking use: weighted field input, or a callback producing one. */
export type SearchWeights<TTable extends PgTable = PgTable> =
  | SearchVectorInput
  | ((table: TTable) => SearchVectorInput);

/** A ranked prefix full-text search request over an existing tsvector target. */
export type PrefixSearchRequest<TEntity extends Entity, TFilter, TTable extends PgTable> = Readonly<
  Omit<PageRequest<TEntity, TFilter>, "orderBy"> & {
    /** The user search string; normalized and tokenized before it reaches SQL. */
    query: string;
    /**
     * The tsvector expression or column to match and rank. Preferred over the opt-in text
     * modes for long content: a GIN `tsvector` index costs the same whether a row holds a
     * name or a multi-kilobyte body.
     */
    vector: SearchVector<TTable>;
    /** The text search configuration; `simple` when omitted. */
    config?: string;
    /**
     * Breaks ties between equally relevant matches; relevance always ranks first. Omitted
     * uses the repository's default order, with id as the final tie-breaker.
     */
    orderBy?: OrderBy<TEntity>;
    mode?: "prefix";
  }
>;

/**
 * A ranked case-insensitive substring search request. Suited to short, selective fields;
 * index `text` with `searchTextIndex` to accelerate substring checks. See the README for
 * guidance.
 */
export type ContainsSearchRequest<
  TEntity extends Entity,
  TFilter,
  TTable extends PgTable,
> = Readonly<
  Omit<PageRequest<TEntity, TFilter>, "orderBy"> & {
    /** The user search string; normalized and tokenized before it reaches SQL. */
    query: string;
    /**
     * The text expression or column matched by case-insensitive substrings. Keep it short:
     * substring checks run per candidate row, so long text is expensive.
     */
    text: SearchText<TTable>;
    /**
     * Weighted fields used to rank matches. Defaults to the weights carried by a
     * `buildSearchText` target; set it when `text` is a column or custom SQL.
     */
    weights?: SearchWeights<TTable>;
    /**
     * Breaks ties between equally relevant matches; relevance always ranks first. Omitted
     * uses the repository's default order, with id as the final tie-breaker.
     */
    orderBy?: OrderBy<TEntity>;
    /** Selects case-insensitive substring matching; `pg_trgm` is only needed for its GIN index. */
    mode: "contains";
  }
>;

/**
 * A ranked typo-tolerant fuzzy search request. Suited to short, selective fields and
 * requires the `pg_trgm` extension; see the README for guidance.
 */
export type FuzzySearchRequest<TEntity extends Entity, TFilter, TTable extends PgTable> = Readonly<
  Omit<PageRequest<TEntity, TFilter>, "orderBy"> & {
    /** The user search string; normalized and tokenized before it reaches SQL. */
    query: string;
    /**
     * The text expression or column matched by substrings and `pg_trgm` word similarity. Keep
     * it short: matching and ranking run per candidate row, so long text is expensive.
     */
    text: SearchText<TTable>;
    /**
     * Weighted fields used to rank matches. Defaults to the weights carried by a
     * `buildSearchText` target; set it when `text` is a column or custom SQL.
     */
    weights?: SearchWeights<TTable>;
    /**
     * Breaks ties between equally relevant matches; relevance always ranks first. Omitted
     * uses the repository's default order, with id as the final tie-breaker.
     */
    orderBy?: OrderBy<TEntity>;
    /** Selects trigram fuzzy matching; requires the `pg_trgm` extension. */
    mode: "fuzzy";
  }
>;

/** A ranked search page request: prefix full-text search or opt-in contains or fuzzy search. */
export type SearchPageRequest<TEntity extends Entity, TFilter, TTable extends PgTable> =
  | PrefixSearchRequest<TEntity, TFilter, TTable>
  | ContainsSearchRequest<TEntity, TFilter, TTable>
  | FuzzySearchRequest<TEntity, TFilter, TTable>;

/** A ranked row before it is projected back into its entity. */
type RankedRow<TEntity extends Entity> = Readonly<{
  entity: TEntity;
  relevance: number;
}>;

type SearchQueryRequest<TTable extends PgTable, TFilter> = Readonly<{
  where?: TFilter;
  order: LogicalOrder;
  query: string;
  vector: SearchVector<TTable>;
  config: string;
  after?: readonly unknown[];
  limit: number;
}>;

type TextSearchQueryRequest<TTable extends PgTable, TFilter> = Readonly<{
  where?: TFilter;
  order: LogicalOrder;
  query: string;
  text: SearchText<TTable>;
  weights?: SearchWeights<TTable>;
  after?: readonly unknown[];
  limit: number;
}>;

type RankedPageQuery<TFilter> = Readonly<{
  where?: TFilter;
  order: LogicalOrder;
  match: SQL;
  relevance: SQL;
  after?: readonly unknown[];
  limit: number;
}>;

/** The logical cursor key prefix of the relevance score; namespaced so no entity field collides. */
const SEARCH_RELEVANCE_PREFIX = "$search.relevance";

/**
 * The logical cursor key of the relevance score for one mode. Scoping the key by mode makes a
 * cursor from another mode fail the order check instead of resuming at a meaningless score.
 */
const searchRelevanceKey = (mode: SearchMode): string => `${SEARCH_RELEVANCE_PREFIX}.${mode}`;

/** Whether a logical order key belongs to the reserved relevance namespace. */
const isRelevanceKey = (key: string): boolean => key.startsWith(SEARCH_RELEVANCE_PREFIX);

/** The mode a search request selects; `prefix` when omitted. */
function searchMode(mode: string | undefined): SearchMode {
  const selected = mode ?? SearchMode.PREFIX;
  const known = SEARCH_MODES.find((candidate) => candidate === selected);
  if (!known) throw new TypeError(`unknown search mode "${selected}"`);

  return known;
}

/**
 * The order a ranked search page walks: relevance descending first, then the requested
 * `orderBy` or the repository's default order, then id. Relevance always prevails; the
 * requested order only breaks ties between equal scores.
 */
function searchOrder<TEntity extends Entity>(
  mode: SearchMode,
  orderBy: OrderBy<TEntity> | undefined,
  fallback: OrderBy<TEntity> | undefined,
): LogicalOrder {
  const requested = resolveOrder(orderBy, fallback);
  if (requested.some(({ key }) => isRelevanceKey(String(key)))) {
    throw new SpindlePaginationError(
      `orderBy cannot use the reserved search key "${SEARCH_RELEVANCE_PREFIX}"`,
    );
  }

  return [{ key: searchRelevanceKey(mode), direction: "desc" }, ...requested];
}

/**
 * Postgres binding for entities whose DTO is exactly their table row, so both
 * mappers are the identity and the column map is derived from the table.
 *
 * One generic class replaces a subclass per entity: the table is the only thing
 * an entity has to supply, and `withContext` is inherited rather than overridden.
 * A repository can narrow or extend its filter through `TFilter`; it defaults to
 * {@link EntityFilter} with SQL extension values and `FilterCondition` values.
 *
 * Pages by the row id, which is the ordering an identity binding can assume; a default
 * order can be passed through `options.orderBy`.
 */
export class PostgresRepository<
  TTable extends PgTable,
  TEntity extends Entity = RowEntity<TTable>,
  TFilter extends EntityFilter<TEntity, DrizzleFilterValue> = EntityFilter<
    TEntity,
    DrizzleFilterValue
  >,
> extends AbstractDrizzleRepository<TTable, TEntity, TFilter, InferInsertModel<TTable>> {
  /**
   * Binds the identity repository for `table`.
   *
   * The entity defaults to {@link RowEntity} of the table, which is the row's own type
   * when it declares an id. A repository of a narrower entity names it explicitly:
   * `PostgresRepository.of<typeof assets, AssetFilter, Asset>(db, assets, options)`.
   */
  static of<
    TTable extends PgTable,
    TFilter extends PostgresIdentityFilter<TTable> = PostgresIdentityFilter<TTable>,
    TEntity extends Entity = RowEntity<TTable>,
  >(
    db: DrizzleDatabase,
    table: TTable,
    options: DrizzleRepositoryOptions<TEntity> = {},
  ): PostgresRepository<TTable, TEntity, TFilter & EntityFilter<TEntity, DrizzleFilterValue>> {
    return new PostgresRepository(db, table, options);
  }

  /**
   * One page of ranked matches, ordered by relevance descending. The request's `orderBy`,
   * or the repository's default order when omitted, breaks ties between equally relevant
   * matches; id follows as the final tie-breaker, so relevance always prevails.
   *
   * Modes:
   * - `prefix` (default): tokenized prefix match against `vector`, ranked with `ts_rank`.
   * - `contains`: case-insensitive substring match over `text`. Every token of any length must
   *   match, so `"depot 42"` finds `"Hauptdepot 42"`. Exact spelling.
   * - `fuzzy`: typo-tolerant substring or `pg_trgm` word similarity over `text`. Tokens
   *   shorter than three characters are ignored; needs the `pg_trgm` extension.
   *
   * `text` can be a `buildSearchText` expression, a column or a SQL expression. `weights`, or
   * the fields `buildSearchText` carries, rank matches by field importance without changing
   * which rows match. Without weights every contains match scores 1, so only `orderBy` and
   * id break ties.
   *
   * Use prefix search for long content and contains or fuzzy for short, selective fields; see
   * the README for measurements. Paging works like `paginate`: pass `limit` and the previous
   * `cursor`, and reset the cursor when the query, filters, weights, mode or order change; a
   * cursor issued for another mode or order is rejected.
   *
   * @example
   * ```ts
   * await locations.search({
   *   query: "depot 42",
   *   text: (t) => buildSearchText([t.name, t.formattedAddress]),
   *   mode: "contains",
   *   limit: 25,
   * });
   * ```
   *
   * @see {@link buildSearchVector} for prefix search, {@link buildSearchText} for text modes.
   * @see [Full-text search](https://github.com/softzweig/spindle/tree/main/packages/drizzle#full-text-search)
   * @human
   */
  async search(
    request: Readonly<SearchPageRequest<TEntity, TFilter, TTable>>,
  ): Promise<Page<TEntity>> {
    const { limit, cursor, where, query, orderBy } = request;
    const order = searchOrder(searchMode(request.mode), orderBy, this.orderBy);

    const page = await this.paginateRows<RankedRow<TEntity>>({
      order,
      limit,
      cursor,
      fetch: (after, fetchLimit) => {
        switch (request.mode) {
          case "contains":
            return this.fetchContainsSearchPage({
              where,
              order,
              query,
              text: request.text,
              weights: request.weights,
              after,
              limit: fetchLimit,
            });

          case "fuzzy":
            return this.fetchFuzzySearchPage({
              where,
              order,
              query,
              text: request.text,
              weights: request.weights,
              after,
              limit: fetchLimit,
            });

          case "prefix":
          case undefined:
            return this.fetchVectorSearchPage({
              where,
              order,
              query,
              vector: request.vector,
              config: request.config ?? DEFAULT_SEARCH_CONFIG,
              after,
              limit: fetchLimit,
            });
        }
      },
      cursorValues: (row) => rankedCursorValues(row, order),
    });

    return { items: page.items.map((row) => row.entity), nextCursor: page.nextCursor };
  }

  /** Selects ranked rows for one prefix search page; the cursor is built before projection. */
  private async fetchVectorSearchPage(
    request: Readonly<SearchQueryRequest<TTable, TFilter>>,
  ): Promise<RankedRow<TEntity>[]> {
    const { where, order, query, vector, config, after, limit } = request;
    const tokens = searchTokens(query);
    if (tokens.length === 0) return [];
    if (after !== undefined) assertSearchAfter(after);

    const searchVector = resolveSearchVector(this.table, vector, config);
    const tsquery = toTsQuery(config, tokens);
    const relevance = sql`ts_rank(${searchVector}, ${tsquery})::double precision`;

    return this.selectRankedPage({
      where,
      order,
      match: sql`${searchVector} @@ ${tsquery}`,
      relevance,
      after,
      limit,
    });
  }

  /** Selects ranked rows for one case-insensitive substring search page. */
  private async fetchContainsSearchPage(
    request: Readonly<TextSearchQueryRequest<TTable, TFilter>>,
  ): Promise<RankedRow<TEntity>[]> {
    const { where, order, query, text, weights, after, limit } = request;
    const tokens = searchTokens(query);
    if (!tokens.length) return [];
    if (after !== undefined) assertSearchAfter(after);

    const textExpression = resolveSearchText(this.table, text);
    const textSql = sql`(${textExpression})`;
    const matches = sql.join(
      tokens.map((token) => literalMatch(token, textSql)),
      sql` and `,
    );
    const parts = searchRankingParts(
      typeof weights === "function" ? weights(this.table) : weights,
      textExpression,
    );
    const relevance = !parts?.length
      ? sql`1::double precision`
      : weightedLiteralSimilarity(tokens, parts);

    return this.selectRankedPage({
      where,
      order,
      match: matches,
      relevance,
      after,
      limit,
    });
  }

  /** Selects ranked rows for one trigram fuzzy search page. */
  private async fetchFuzzySearchPage(
    request: Readonly<TextSearchQueryRequest<TTable, TFilter>>,
  ): Promise<RankedRow<TEntity>[]> {
    const { where, order, query, text, weights, after, limit } = request;
    const tokens = fuzzySearchTokens(query);
    if (!tokens.length) return [];
    if (after !== undefined) assertSearchAfter(after);

    const textExpression = resolveSearchText(this.table, text);
    const textSql = sql`(${textExpression})`;
    const matches = sql.join(
      tokens.map((token) => tokenMatch(token, textSql)),
      sql` and `,
    );
    const parts = searchRankingParts(
      typeof weights === "function" ? weights(this.table) : weights,
      textExpression,
    );
    const relevance = !parts?.length
      ? textSimilarity(tokens, textSql)
      : weightedSimilarity({ tokens, parts, textSql });

    return this.selectRankedPage({
      where,
      order,
      match: matches,
      relevance,
      after,
      limit,
    });
  }

  /** Runs a ranked page select with the common keyset, ordering and projection behavior. */
  private async selectRankedPage(
    request: Readonly<RankedPageQuery<TFilter>>,
  ): Promise<RankedRow<TEntity>[]> {
    const { where, order, match, relevance, after, limit } = request;
    const sorts = sortsOf(this.table, order, after, (key) =>
      isRelevanceKey(key) ? relevance : undefined,
    );

    const scoped = and(
      where && this.where(where),
      match,
      after === undefined ? undefined : keysetAfter(sorts),
    );

    const columns = getTableColumns(this.table);
    const alias = relevanceAlias(columns);
    // Sort by the projected alias so the relevance score is computed once per row instead of
    // again in ORDER BY; the keyset predicate still evaluates the expression on later pages.
    const projectedSorts = sorts.map(({ expression, direction }) => ({
      expression: expression === relevance ? sql`${sql.identifier(alias)}` : expression,
      direction,
    }));
    const rows = await (this.db.select as unknown as ProjectingSelect)({
      ...columns,
      [alias]: relevance.as(alias),
    })
      .from(this.source())
      .where(scoped)
      .orderBy(...orderOf(projectedSorts))
      .limit(limit);

    return rows.map(({ [alias]: rank, ...entity }) => ({
      entity: this.toDto(entity as InferSelectModel<TTable>),
      relevance: Number(rank),
    }));
  }

  /**
   * Patches a row by id, with support for `mergeJson` values on JSON columns.
   *
   * @see {@link patchWhere}
   */
  override async patch(id: EntityId<TEntity>, patch: JsonPatch<TTable, TEntity>): Promise<TEntity> {
    const [updated] = await this.patchWhere(this.idFilter([id]), patch);
    if (!updated) throw RepositoryError.notFound(`Entity with id ${id} not found`, { id });
    return updated;
  }

  /**
   * Patches every row matching a filter, compiling `mergeJson` values on JSON columns into
   * SQL merge expressions instead of passing them through as plain values.
   */
  override async patchWhere(
    filter: Readonly<TFilter>,
    patch: JsonPatch<TTable, TEntity>,
  ): Promise<TEntity[]> {
    const sqlFilter = this.where(filter);
    if (!sqlFilter) return [];

    const root = isMergeJson(patch) ? patch : undefined;
    const fields = root ? root.value : patch;

    if (!isJsonObject(fields)) {
      throw new TypeError("mergeJson patch must be an object");
    }

    // Compile the patch into a set of column assignments, handling JSON merge expressions
    // @since https://github.com/softzweig/spindle/issues/32
    const patchSet = Object.fromEntries(
      Object.entries(fields)
        .filter(([, value]) => value !== undefined)
        .map(([property, value]) => [
          property,
          this.compilePatchValue({ property, value, options: root?.options }),
        ]),
    );

    if (!Object.keys(patchSet).length) {
      throw new TypeError("patch names no column");
    }

    const rows = await this.attempt(() =>
      this.db.update(this.source()).set(patchSet).where(sqlFilter).returning(),
    );

    return this.toDtos(rows);
  }

  /** Compiles one patched property into a plain value or a JSON merge expression. */
  private compilePatchValue({ property, value, options }: PatchValueInput): unknown {
    const column = getTableColumns(this.table)[property];
    if (!column) throw new TypeError(`patch property "${property}" has no column mapping`);

    if (!isJsonColumn(column)) {
      if (isMergeJson(value)) {
        throw new TypeError(`column "${property}" is not a JSON column`);
      }

      return value;
    }

    const merges = isMergeJson(value) || containsMergeJson(value);
    if (!merges) return value;

    return mergeJsonExpression({ column, property, value, options });
  }

  protected toDto(row: InferSelectModel<TTable>): TEntity {
    return row as TEntity;
  }

  protected toRow(
    dto: Readonly<Partial<EntityInsert<TEntity>>>,
  ): Partial<InferInsertModel<TTable>> {
    // The entity is the row by construction, so no field mapping happens here.
    return dto as unknown as Partial<InferInsertModel<TTable>>;
  }

  override idFilter(ids: readonly EntityId<TEntity>[]): TFilter {
    return { id: [...ids] } as unknown as TFilter;
  }
}

/** Resolves a request's vector against the repository's table. */
function resolveSearchVector<TTable extends PgTable>(
  table: TTable,
  vector: SearchVector<TTable>,
  config: string,
): Column | SQL {
  const expression = typeof vector === "function" ? vector(table, config) : vector;

  return searchExpression(expression, "search vector");
}

/** Resolves a request's text expression against the repository's table. */
function resolveSearchText<TTable extends PgTable>(
  table: TTable,
  text: SearchText<TTable>,
): Column | SQL {
  const expression = typeof text === "function" ? text(table) : text;

  return searchExpression(expression, "search text");
}

function searchExpression(value: unknown, name: "search vector" | "search text"): Column | SQL {
  if (is(value, Column) || is(value, SQL)) return value;

  throw new TypeError(`${name} must be a column or a SQL expression`);
}

/**
 * Average per-token score against one text target. A token that occurs literally scores one;
 * only a fuzzy match pays for `word_similarity`.
 * Useful primarily as a fallback in case we have no weight differences between fields.
 *
 * @human
 */
function textSimilarity(tokens: readonly string[], textSql: SQL): SQL {
  const tokenScores = tokens.map(
    (token) =>
      sql`case when ${literalMatch(token, textSql)} then 1::double precision else word_similarity(${token}, ${textSql})::double precision end`,
  );

  return sql`(${sql.join(tokenScores, sql` + `)}) / ${tokens.length}`;
}

/**
 * Average per-token score weighted across ranking fields, normalized so a literal match in
 * every field scores one. A token that occurs literally in the text scores its literal
 * coverage across the fields; only a token matched fuzzily evaluates `word_similarity`.
 */
function weightedSimilarity({ tokens, parts, textSql }: WeightedSimilarityInput): SQL {
  const scores = tokens.map((token) => weightedTokenScore({ token, parts, textSql }));

  return sql`(${sql.join(scores, sql` + `)}) / (${tokens.length} * ${weightSumSql(parts)})`;
}

/** Average literal field coverage for contains matching, normalized to score 1 at full coverage. */
function weightedLiteralSimilarity(
  tokens: readonly string[],
  parts: readonly SearchVectorPart[],
): SQL {
  const scores = tokens.map((token) => literalFieldCoverage(token, parts));

  return sql`(${sql.join(scores, sql` + `)}) / (${tokens.length} * ${weightSumSql(parts)})`;
}

/** Scores one token across weighted fields: literal field coverage or fuzzy similarity. */
function weightedTokenScore({ token, parts, textSql }: WeightedTokenScoreInput): SQL {
  const literalCoverage = literalFieldCoverage(token, parts);
  const fuzzyCoverage = sql.join(
    parts.map(({ field, weight }) => {
      const factor = weightFactorSql(weight);

      return sql`word_similarity(${token}, coalesce(${field}, ''))::double precision * ${factor}`;
    }),
    sql` + `,
  );

  return sql`case when ${literalMatch(token, textSql)} then ${literalCoverage} else ${fuzzyCoverage} end`;
}

/** Weighted literal coverage of one token across the ranked fields. */
function literalFieldCoverage(token: string, parts: readonly SearchVectorPart[]): SQL {
  return sql.join(
    parts.map(({ field, weight }) => {
      const literal = literalMatch(token, sql`coalesce(${field}, '')`);

      return sql`(case when ${literal} then 1::double precision else 0::double precision end) * ${weightFactorSql(weight)}`;
    }),
    sql` + `,
  );
}

/** Sum of the ranking field factors, as a parenthesized SQL expression. */
function weightSumSql(parts: readonly SearchVectorPart[]): SQL {
  return sql`(${sql.join(
    parts.map(({ weight }) => weightFactorSql(weight)),
    sql` + `,
  )})`;
}

/** SQL literal for a field weight factor in ranking expressions. */
function weightFactorSql(weight: SearchVectorPart["weight"]): SQL {
  return sql.raw(String(searchWeightFactor(weight)));
}

/** Matches a token by literal substring or `pg_trgm` word similarity. */
function tokenMatch(token: string, textSql: SQL): SQL {
  return sql`(${literalMatch(token, textSql)} or ${token} <% ${textSql})`;
}

/** Case-insensitive substring condition shared by contains matching and fuzzy's literal shortcut. */
function literalMatch(token: string, expression: SQL): SQL {
  return sql`${expression} ilike '%' || ${token} || '%'`;
}

/** The cursor values of a ranked row: its relevance, then the entity fields the order walks. */
function rankedCursorValues<TEntity extends Entity>(
  row: RankedRow<TEntity>,
  order: LogicalOrder,
): unknown[] {
  const fields = order.slice(1).map(({ key }) => row.entity[key as keyof TEntity]);

  return [row.relevance, ...fields];
}

/** Validates decoded cursor values before they enter search predicates. */
function assertSearchAfter([relevance, ...orderValues]: readonly unknown[]): void {
  if (typeof relevance !== "number" || !Number.isFinite(relevance)) {
    throw new SpindlePaginationError("search cursor relevance must be a finite number");
  }

  if (orderValues.includes(null)) {
    throw new SpindlePaginationError("search cursor order values must not be null");
  }
}

/** A select key for the rank that cannot collide with the table's own columns. */
function relevanceAlias(columns: Record<string, Column>): string {
  let alias = "$spindle.search.relevance";
  while (Object.hasOwn(columns, alias)) alias = `_${alias}`;

  return alias;
}
