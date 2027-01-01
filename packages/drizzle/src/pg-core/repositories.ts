import {
  type Entity,
  type EntityFilter,
  type EntityId,
  type EntityInsert,
  type LogicalOrder,
  type Page,
  type PageRequest,
  RepositoryError,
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
import { buildSearchVector, DEFAULT_SEARCH_CONFIG, searchTokens, toTsQuery } from "./search.js";

type PatchValueInput = Readonly<{
  property: string;
  value: unknown;
  options?: MergeJsonOptions;
}>;

type PostgresIdentityFilter<TTable extends PgTable> = EntityFilter<
  RowEntity<TTable>,
  DrizzleFilterValue
>;

/** A resolved search vector: a callback receiving the table and config, or an expression. */
export type SearchVector<TTable extends PgTable = PgTable> =
  | Column
  | SQL
  | ((table: TTable, config: string) => Column | SQL);

/** A ranked search page request: the page options without `orderBy`, plus the query and vector. */
export type SearchPageRequest<TEntity extends Entity, TFilter, TTable extends PgTable> = Readonly<
  Omit<PageRequest<TEntity, TFilter>, "orderBy"> & {
    /** The user search string; normalized and tokenized before it reaches SQL. */
    query: string;
    /** The vector to match and rank, from `buildSearchVector` or any column or SQL expression. */
    vector: SearchVector<TTable>;
    /** The text search configuration; `simple` when omitted. */
    config?: string;
  }
>;

/** A ranked row before it is projected back into its entity. */
type RankedRow<TEntity extends Entity> = Readonly<{
  entity: TEntity;
  relevance: number;
}>;

type SearchQueryRequest<TTable extends PgTable, TFilter> = Readonly<{
  where?: TFilter;
  query: string;
  vector: SearchVector<TTable>;
  config: string;
  after?: readonly unknown[];
  limit: number;
}>;

/** The logical cursor key of the relevance score; namespaced so no entity field collides. */
const SEARCH_RELEVANCE_KEY = "$search.relevance";

/** The fixed order a ranked search page walks: relevance descending, then id ascending. */
const searchOrder = (): LogicalOrder => [
  { key: SEARCH_RELEVANCE_KEY, direction: "desc" },
  { key: "id", direction: "asc" },
];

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
   * One page of ranked full-text search matches, ordered by relevance descending and id
   * ascending.
   *
   * @note
   * Ranked full-text searches are by its very nature approximate and paginated.
   * In the decision of naming this function, we chose `search` to reflect its focus on full-text
   * search rather than general filtering. Hence, the pagination is a natural extension and
   * follows the same conventions as other paginated queries.
   *
   * @implNote
   * `query` is split into Unicode letter and number tokens, matched as prefixes with AND
   * semantics against `vector`. `where` is applied through the repository's own filters.
   * `vector` may be built with `buildSearchVector`, a custom SQL expression or an existing
   * `tsvector` column. The cursor resumes after the last row's relevance and id; as with
   * `paginate`, callers reset it when they change the query or filters.
   *
   * @example
   * ```ts
   * import { PostgresRepository, buildSearchVector } from "@softzweig/spindle-drizzle/pg-core";
   *
   * const locations = PostgresRepository.of(db, locationsTable);
   *
   * const page = await locations.search({
   *   where: { organizationId },
   *   query: "hamburg depot",
   *   vector: (t) => buildSearchVector([t.name, t.formattedAddress]),
   *   limit: 25,
   *   cursor,
   * });
   * ```
   *
   * @see {@link buildSearchVector}
   * @see https://github.com/softzweig/spindle/issues/41
   * @human
   */
  async search(
    request: Readonly<SearchPageRequest<TEntity, TFilter, TTable>>,
  ): Promise<Page<TEntity>> {
    const { limit, cursor, where, query, vector, config = DEFAULT_SEARCH_CONFIG } = request;

    const page = await this.paginateRows<RankedRow<TEntity>>({
      order: searchOrder(),
      limit,
      cursor,
      fetch: (after, fetchLimit) =>
        this.fetchSearchPage({ where, query, vector, config, after, limit: fetchLimit }),
      cursorValues: (row) => [row.relevance, row.entity.id],
    });

    return { items: page.items.map((row) => row.entity), nextCursor: page.nextCursor };
  }

  /** Selects ranked rows for one search page; the cursor is built before entity projection. */
  private async fetchSearchPage(
    request: Readonly<SearchQueryRequest<TTable, TFilter>>,
  ): Promise<RankedRow<TEntity>[]> {
    const { where, query, vector, config, after, limit } = request;
    const tokens = searchTokens(query);
    if (tokens.length === 0) return [];
    if (after !== undefined) assertSearchAfter(after);

    const searchVector = resolveSearchVector(this.table, vector, config);
    const tsquery = toTsQuery(config, tokens);
    const relevance = sql`ts_rank(${searchVector}, ${tsquery})::double precision`;
    const sorts = sortsOf(this.table, searchOrder(), after, (key) =>
      key === SEARCH_RELEVANCE_KEY ? relevance : undefined,
    );

    const scoped = and(
      where && this.where(where),
      sql`${searchVector} @@ ${tsquery}`,
      after === undefined ? undefined : keysetAfter(sorts),
    );

    const columns = getTableColumns(this.table);
    const alias = relevanceAlias(columns);
    const rows = await (this.db.select as unknown as ProjectingSelect)({
      ...columns,
      [alias]: relevance,
    })
      .from(this.source())
      .where(scoped)
      .orderBy(...orderOf(sorts))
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

  if (is(expression, Column) || is(expression, SQL)) return expression;

  throw new TypeError("search vector must be a column or a SQL expression");
}

/** Validates decoded cursor values before they enter search predicates. */
function assertSearchAfter([relevance, id]: readonly unknown[]): void {
  if (typeof relevance !== "number" || !Number.isFinite(relevance)) {
    throw new SpindlePaginationError("search cursor relevance must be a finite number");
  }

  if (typeof id === "number" ? !Number.isFinite(id) : typeof id !== "string") {
    throw new SpindlePaginationError("search cursor id must be a string or a number");
  }
}

/** A select key for the rank that cannot collide with the table's own columns. */
function relevanceAlias(columns: Record<string, Column>): string {
  let alias = "$spindle.search.relevance";
  while (Object.hasOwn(columns, alias)) alias = `_${alias}`;

  return alias;
}
