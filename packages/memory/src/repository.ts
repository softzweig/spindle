import { randomUUID } from "node:crypto";
import {
  AbstractRepository,
  type Entity,
  type EntityFilter,
  type EntityId,
  type EntityInsert,
  type EntityPatch,
  type FetchPageRequest,
  type OrderBy,
  type RepositoryContext,
  RepositoryError,
  type ResolvedOrder,
  SpindlePaginationError,
} from "@softzweig/spindle-core/repository";
import { TRANSACTION_EXECUTOR } from "@softzweig/spindle-core/transactional";
import deepEqual from "fast-deep-equal";
import { MemoryStore } from "./store.js";

/** The context a memory repository passes to a transaction callback. */
export interface MemoryContext<TEntity extends Entity = Entity> extends RepositoryContext {
  /** The store this context is bound to. */
  readonly store: MemoryStore<TEntity>;

  /** The same store, in the slot a transaction runner reads back. */
  readonly [TRANSACTION_EXECUTOR]: MemoryStore<TEntity>;
}

/**
 * How a row may record when it was written: a date, an ISO string or an epoch number.
 *
 * Each orders correctly among its own kind, which is all paging asks of it.
 */
export type CreatedAtValue = Date | string | number;

/** Options a memory repository is built with. */
export type MemoryRepositoryOptions<TEntity extends Entity> = Readonly<{
  /**
   * The order a page walks in when a request does not name one; `id` ascending when
   * omitted. The `id` is appended as the tie-breaker with the direction of the last key,
   * so a default that repeats values still walks every row once.
   */
  orderBy?: OrderBy<TEntity>;
}>;

/**
 * A repository over rows held in process memory.
 *
 * Ephemeral by design: everything is gone when the process is, so this is meant
 * for tests and for wiring a service before a real store exists. Filters follow
 * the same rules as the SQL adapters, a scalar matches equality, an array matches
 * membership, `null` matches a null or absent value, and an undefined value is
 * ignored. Values compare by structure, so a date or an object a caller built
 * separately still matches the row holding its equal. Writes with no clause in
 * their filter match nothing, again like the SQL adapters, so a forgotten filter
 * cannot take the whole store with it.
 *
 * A transaction snapshots the store it is bound to. Repositories constructed on
 * the same store share their rows and their rollbacks; repositories on separate
 * stores are independent.
 */
export class MemoryRepository<
  TEntity extends Entity,
  TFilter extends EntityFilter<TEntity> = EntityFilter<TEntity>,
> extends AbstractRepository<TEntity, MemoryContext<TEntity>, TFilter> {
  /**
   * A repository that pages by id, the ordering every entity is guaranteed to have.
   *
   * @param store The store it starts on; a fresh one when omitted.
   */
  static byId<
    TEntity extends Entity,
    TFilter extends EntityFilter<TEntity> = EntityFilter<TEntity>,
  >(store?: MemoryStore<TEntity>): MemoryRepository<TEntity, TFilter> {
    return new MemoryRepository<TEntity, TFilter>({}, store);
  }

  /**
   * A repository that pages newest first, the id breaking ties.
   *
   * What a set whose timestamps repeat needs: the timestamp orders the pages and the id
   * makes that order total, so two rows written at the same time cannot hide each other.
   *
   * @param store The store it starts on; a fresh one when omitted.
   */
  static byCreatedAt<
    TEntity extends Entity & Readonly<{ createdAt: CreatedAtValue }>,
    TFilter extends EntityFilter<TEntity> = EntityFilter<TEntity>,
  >(store?: MemoryStore<TEntity>): MemoryRepository<TEntity, TFilter> {
    return new MemoryRepository<TEntity, TFilter>(
      { orderBy: { createdAt: "desc" } as OrderBy<TEntity> },
      store,
    );
  }

  /**
   * @param options.orderBy The order a page walks in when a request does not name one;
   *   `id` ascending when omitted.
   * @param store The store the repository starts on; a fresh one when omitted.
   */
  constructor(
    options: MemoryRepositoryOptions<TEntity> = {},
    store: MemoryStore<TEntity> = new MemoryStore<TEntity>(),
  ) {
    super({
      context: { [TRANSACTION_EXECUTOR]: store, store, isInTransaction: false },
      createTransaction: (context, work) =>
        context.store.transaction(async () => work({ ...context, isInTransaction: true })),
      orderBy: options.orderBy,
    });
  }

  /** The store this repository reads and writes. */
  get store(): MemoryStore<TEntity> {
    return this.context.store;
  }

  override async findMany(filter: Readonly<TFilter & { limit?: number }>): Promise<TEntity[]> {
    const { limit } = filter;
    const matched = this.store.all.filter((entity) => this.matches(entity, filter));

    return limit != null ? matched.slice(0, limit) : matched;
  }

  override async insert(dto: Readonly<EntityInsert<TEntity>>): Promise<TEntity> {
    // The core contract promises an id when the caller does not supply one.
    const entity = { ...dto, id: dto.id ?? randomUUID() } as TEntity;

    // SQL rejects a duplicate primary key, so the in-memory store has to as well, or a test
    // that overwrites a row would pass here and fail on a real backend.
    if (this.store.get(entity.id)) {
      throw RepositoryError.conflict(`Entity with id ${entity.id} already exists`, {
        id: entity.id,
      });
    }

    return this.store.set(entity);
  }

  override async patchWhere(
    filter: Readonly<TFilter>,
    patch: EntityPatch<TEntity>,
  ): Promise<TEntity[]> {
    if (!hasClause(filter)) return [];

    const matched = await this.findMany(filter);

    return matched.map((entity) => this.store.set({ ...entity, ...patch }));
  }

  override async deleteWhere(filter: Readonly<TFilter>): Promise<TEntity[]> {
    if (!hasClause(filter)) return [];

    const matched = await this.findMany(filter);

    return matched.flatMap(({ id }) => this.store.delete(id) ?? []);
  }

  override idFilter(ids: readonly EntityId<TEntity>[]): TFilter {
    return { id: [...ids] } as TFilter;
  }

  /**
   * The rows of one page, in the order the request resolved to.
   *
   * Sorting happens per call, which is fine for the sizes a test holds; a repository
   * that pages far larger sets should keep its rows ordered on write.
   */
  protected override async fetchPage(
    request: Readonly<FetchPageRequest<TEntity, TFilter>>,
  ): Promise<TEntity[]> {
    const { where, order, after, limit } = request;
    const matched = this.store.all.filter(
      (entity) => where === undefined || this.matches(entity, where),
    );

    for (const { key } of order) {
      if (matched.some((entity) => !Object.hasOwn(entity, key))) {
        throw new SpindlePaginationError(`orderBy property "${String(key)}" has no matching field`);
      }
    }

    return matched
      .filter((entity) => after === undefined || compareToCursor(entity, order, after) > 0)
      .sort((left, right) => compareRows(left, right, order))
      .slice(0, limit);
  }

  /**
   * Whether `entity` matches every defined key of `filter`.
   *
   * Values compare by structure rather than identity, so a date, an array or a nested
   * object a caller built separately still matches the stored row.
   *
   * Protected so a custom filter can carry semantics the default property comparison cannot
   * express, the way a dialect repository overrides its own. A key the row does not have is
   * a mistake, the same way a filter on an unmapped column is for SQL, and throws instead of
   * silently matching nothing; that check needs a row to look at, so an empty store cannot
   * reject it.
   */
  protected matches(entity: TEntity, filter: Readonly<TFilter>): boolean {
    return Object.entries(filter).every(([property, expected]) => {
      // `limit` is the row count `findMany` applies, not a clause.
      if (property === "limit" || expected === undefined) return true;

      if (!Object.hasOwn(entity, property)) {
        throw new TypeError(`filter property "${property}" has no matching field`);
      }

      const actual = entity[property];

      // A row whose value is null behaves like a NULL column.
      if (expected === null) return actual == null;

      return Array.isArray(expected)
        ? expected.some((value) => deepEqual(actual, value))
        : deepEqual(actual, expected);
    });
  }
}

/** Whether `filter` carries at least one clause; an undefined value is not one. */
function hasClause(filter: Readonly<Record<string, unknown>>): boolean {
  return Object.values(filter).some((value) => value !== undefined);
}

/** Orders two rows by a resolved order, negative when `left` comes first. */
function compareRows<TEntity extends Entity>(
  left: TEntity,
  right: TEntity,
  order: ResolvedOrder<TEntity>,
): number {
  for (const { key, direction } of order) {
    const result = compareValues(left[key], right[key]);

    if (result !== 0) return direction === "desc" ? -result : result;
  }

  return 0;
}

/** Orders a row against a cursor position, negative when the row comes before it. */
function compareToCursor<TEntity extends Entity>(
  entity: TEntity,
  order: ResolvedOrder<TEntity>,
  after: readonly unknown[],
): number {
  for (const [index, { key, direction }] of order.entries()) {
    const result = compareValues(entity[key], after[index]);

    if (result !== 0) return direction === "desc" ? -result : result;
  }

  return 0;
}

/**
 * Orders two values the way SQL orders the columns they came from: strings
 * lexicographically, numbers numerically, dates chronologically, booleans false first.
 */
function compareValues(left: unknown, right: unknown): number {
  if (left === right) return 0;
  if (typeof left === "number" && typeof right === "number") return left < right ? -1 : 1;
  if (typeof left === "string" && typeof right === "string") return left < right ? -1 : 1;
  if (typeof left === "boolean" && typeof right === "boolean") return left ? 1 : -1;
  if (left instanceof Date && right instanceof Date) {
    return compareValues(left.getTime(), right.getTime());
  }

  throw new SpindlePaginationError("orderBy values must be strings, numbers, booleans or dates");
}
