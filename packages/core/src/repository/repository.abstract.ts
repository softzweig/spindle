import { BaseTransactional, type TransactionRunner } from "../transactional.js";
import {
  decodeCursor,
  encodeCursor,
  type FetchPageRequest,
  type LogicalOrder,
  type OrderBy,
  type Page,
  type PageRequest,
  resolveOrder,
  SpindlePaginationError,
  toPage,
} from "./pagination.js";
import { RepositoryError } from "./repository.error.js";
import type {
  Entity,
  EntityFilter,
  EntityId,
  EntityInsert,
  EntityPatch,
  Repository,
  RepositoryContext,
} from "./repository.js";

/** What a backend hands {@link AbstractRepository.paginateRows} for one page. */
type PaginateRowsRequest<TRow> = Readonly<{
  /** The resolved logical order the page walks in. */
  order: LogicalOrder;
  /** Maximum number of items the page may hold; a positive integer. */
  limit: number;
  /** The opaque token of the page to continue; omitted for the first page. */
  cursor?: string;
  /** Fetches rows strictly after `after`, up to `limit`, which is one past the page. */
  fetch: (after: readonly unknown[] | undefined, limit: number) => Promise<readonly TRow[]>;
  /** Reads a row's cursor values, aligned with `order`. */
  cursorValues: (row: TRow) => readonly unknown[];
}>;

/**
 * Base for every repository: implements the id lookups and the paging arithmetic once, so
 * an adapter only has to describe how to query rows in a resolved order.
 *
 * `findMany`, `insert`, `patchWhere`, `deleteWhere` and `fetchPage` stay abstract, they are
 * the parts that genuinely differ per backend; the transaction plumbing comes from
 * {@link BaseTransactional}.
 */
export abstract class AbstractRepository<
    TEntity extends Entity,
    TContext extends RepositoryContext = RepositoryContext,
    TFilter extends EntityFilter<TEntity> = EntityFilter<TEntity>,
  >
  extends BaseTransactional<TContext>
  implements Repository<TEntity, TContext, TFilter>
{
  /** The order a page walks in when its request does not name one. */
  protected readonly orderBy: OrderBy<TEntity> | undefined;

  /**
   * @param options.context The context this repository is bound to.
   * @param options.createTransaction The runner transactions are opened with.
   * @param options.orderBy The order a page walks in when a request does not name one;
   *   `id` ascending when omitted.
   */
  constructor(
    options: Readonly<{
      context: TContext;
      createTransaction: TransactionRunner<TContext>;
      orderBy?: OrderBy<TEntity>;
    }>,
  ) {
    super(options.context, options.createTransaction);
    this.orderBy = options.orderBy;
  }

  abstract findMany(filter: Readonly<TFilter & { limit?: number }>): Promise<TEntity[]>;

  abstract insert(dto: Readonly<EntityInsert<TEntity>>): Promise<TEntity>;

  abstract patchWhere(filter: Readonly<TFilter>, patch: EntityPatch<TEntity>): Promise<TEntity[]>;

  abstract deleteWhere(filter: Readonly<TFilter>): Promise<TEntity[]>;

  abstract idFilter(ids: readonly EntityId<TEntity>[]): TFilter;

  /**
   * One page of rows, in the order the request resolved to.
   *
   * The rows come back unsliced and in that order; {@link toPage} slices them into the
   * page its caller asked for.
   */
  protected abstract fetchPage(
    request: Readonly<FetchPageRequest<TEntity, TFilter>>,
  ): Promise<TEntity[]>;

  /**
   * One page of entities, and the opaque token that continues it.
   *
   * @see {@link Repository.paginate}
   */
  async paginate(request: Readonly<PageRequest<TEntity, TFilter>>): Promise<Page<TEntity>> {
    const { limit, cursor, where, orderBy } = request;
    const order = resolveOrder(orderBy, this.orderBy);

    return this.paginateRows({
      order,
      limit,
      cursor,
      fetch: (after, limit) => this.fetchPage({ where, order, after, limit }),
      cursorValues: (row) => order.map(({ key }) => row[key]),
    });
  }

  /**
   * Slices rows a backend fetched in a logical order into a page and encodes the cursor
   * that continues it.
   *
   * The row type is the backend's own, so a query that carries extra values (a search
   * rank, say) can read them into the cursor before the caller projects its rows into
   * entities. The cursor order carries logical identifiers only, never SQL expressions.
   */
  protected async paginateRows<TRow>(request: PaginateRowsRequest<TRow>): Promise<Page<TRow>> {
    const { order, limit, cursor, fetch, cursorValues } = request;

    // A page of nothing is a caller mistake, and slicing by a fraction or a NaN hides it.
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`page limit must be a positive integer, got ${limit}`);
    }

    const after = cursor === undefined ? undefined : resumeAfter(cursor, order);

    // The one row past the page is what tells a full page from the last one.
    const rows = await fetch(after, limit + 1);

    return toPage(rows, limit, (row) => encodeCursor(order, cursorValues(row)));
  }

  async patch(id: EntityId<TEntity>, patch: EntityPatch<TEntity>): Promise<TEntity> {
    const [updated] = await this.patchWhere(this.idFilter([id]), patch);
    if (!updated) {
      throw RepositoryError.notFound(`Entity with id ${id} not found`, { id });
    }
    return updated;
  }

  /** Deletes the rows matching `ids`, through {@link deleteWhere}. */
  async delete(ids: readonly EntityId<TEntity>[]): Promise<TEntity[]> {
    if (ids.length === 0) return [];
    return this.deleteWhere(this.idFilter(ids));
  }

  /** First match of `filter`; `null` when nothing matches. */
  async findOne(filter: Readonly<TFilter>): Promise<TEntity | null> {
    const [found] = await this.findMany({ ...filter, limit: 1 });
    return found ?? null;
  }

  /** Whether any row matches `filter`, through {@link findOne}. */
  async exists(filter: Readonly<TFilter>): Promise<boolean> {
    return (await this.findOne(filter)) != null;
  }

  /**
   * Counts the rows matching `filter`.
   *
   * The default loads them through {@link findMany}; adapters should override it
   * with a count query when the backend can do better.
   */
  async count(filter: Readonly<TFilter>): Promise<number> {
    return (await this.findMany(filter)).length;
  }

  /** Reads a single row by id; `null` when it does not exist. */
  async findById(id: EntityId<TEntity>): Promise<TEntity | null> {
    return this.findOne(this.idFilter([id]));
  }

  /** Reads the rows matching `ids`; unknown ids are simply absent from the result. */
  async findByIds(ids: readonly EntityId<TEntity>[]): Promise<TEntity[]> {
    if (ids.length === 0) return [];
    return this.findMany(this.idFilter(ids));
  }
}

/**
 * The values a continued page resumes after.
 *
 * A token read in a different order than the one requested is a caller mistake: its values
 * point at a place that means something else in this order.
 */
function resumeAfter(cursor: string, order: LogicalOrder): readonly unknown[] {
  const decoded = decodeCursor(cursor);
  const sameOrder =
    decoded.order.length === order.length &&
    decoded.order.every(({ key, direction }, index) => {
      return order[index]?.direction === direction && String(order[index].key) === key;
    });

  if (!sameOrder) throw new SpindlePaginationError("cursor does not match the requested orderBy");

  return decoded.values;
}
