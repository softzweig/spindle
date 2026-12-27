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
  type SortDirection,
  SpindlePaginationError,
} from "@softzweig/spindle-core/repository";
import { TRANSACTION_EXECUTOR } from "@softzweig/spindle-core/transactional";
import {
  and,
  asc,
  type Column,
  desc,
  eq,
  getTableColumns,
  gt,
  type InferInsertModel,
  type InferSelectModel,
  inArray,
  isNull,
  lt,
  or,
  type SQL,
  sql,
  type Table,
} from "drizzle-orm";
import { toRepositoryError } from "./errors.js";
import { type DrizzleFilterValue, isFilterCondition } from "./filter.js";

/** A row as returned by a statement whose table type is only known generically. */
type Row = Record<string, unknown>;

/**
 * A row that can stand as an entity: the columns the table selects, and an id a repository
 * addresses rows by.
 *
 * A row that already carries a string or number id is used as it is, so the entity stays
 * exactly the selected type. A table without one gets the id added.
 *
 * Unlike `Entity & InferSelectModel<TTable>`, no index signature is added, so the entity
 * keeps exactly the table's keys and a property the table does not have is a type error.
 */
export type RowEntity<TTable extends Table> =
  InferSelectModel<TTable> extends {
    id: string | number;
  }
    ? InferSelectModel<TTable>
    : InferSelectModel<TTable> & { id: string | number };

/** A selected row set, with the limit step every dialect supports. */
interface SelectedTable {
  where(condition: SQL | undefined): PromiseLike<Row[]>;
  limit(count: number): { where(condition: SQL | undefined): PromiseLike<Row[]> };
}

/**
 * The builder a page reads: drizzle's own, narrowed to the steps that narrow, order and
 * limit. Reached through the cast in {@link AbstractDrizzleRepository.fetchPage} so the
 * shared port stays dialect-neutral; `orderBy` is overloaded per dialect, which is why the
 * shared shape cannot name it.
 */
interface PageQuery extends PromiseLike<Row[]> {
  where(condition: SQL | undefined): PageQuery;
  orderBy(...columns: (SQL | Column)[]): PageQuery;
  limit(count: number): PageQuery;
}

/**
 * The projection form of `select`, which every dialect's builder has.
 *
 * Every dialect's `select()` takes a projection, but naming it on
 * {@link DrizzleDatabase} would make the shared shape stricter than the
 * databases this package drives actually are.
 */
type ProjectingSelect = (projection: Record<string, SQL | Column>) => {
  from(table: Table): { where(condition: SQL | undefined): PromiseLike<Row[]> };
};

/**
 * The slice of a drizzle database this package drives.
 *
 * Deliberately structural and dialect-agnostic: drizzle has no cross-dialect
 * database base type, but every `drizzle()` instance, Postgres, MySQL or
 * SQLite, satisfies this shape, and so does a transaction handle.
 */
export interface DrizzleDatabase {
  select(): {
    from(table: Table): SelectedTable;
  };
  insert(table: Table): {
    values(values: Row): { returning(): PromiseLike<Row[]> };
  };
  update(table: Table): {
    set(values: Row): { where(condition: SQL): { returning(): PromiseLike<Row[]> } };
  };
  delete(table: Table): {
    where(condition: SQL): { returning(): PromiseLike<Row[]> };
  };
  transaction<T>(callback: (transaction: DrizzleDatabase) => Promise<T>): Promise<T>;
}

/** The context a drizzle repository passes to a transaction callback. */
export interface DrizzleContext extends RepositoryContext {
  /** The executor this context is bound to, the transaction handle. */
  readonly db: DrizzleDatabase;

  /** The same handle, in the slot a nested transaction runner reads back. */
  readonly [TRANSACTION_EXECUTOR]: DrizzleDatabase;
}

/** One key of a page order: the column and the direction it is walked in. */
type SqlSort = Readonly<{
  column: Column;
  direction: SortDirection;
}>;

/** One key of a continued page: the column, its direction and the cursor value compared. */
type SqlSortKey = SqlSort & Readonly<{ value: unknown }>;

/**
 * The clause a keyset page narrows by: the first key past its value, or a tie on it and the
 * next key past its value, down to the last key. Comparing the keys in order keeps pages
 * from overlapping when the leading key repeats.
 */
function keysetAfter(keys: readonly SqlSortKey[]): SQL | undefined {
  const [key, ...rest] = keys;
  if (!key) return undefined;

  const past = key.direction === "desc" ? lt(key.column, key.value) : gt(key.column, key.value);
  const tail = keysetAfter(rest);
  if (!tail) return past;

  const tie = and(eq(key.column, key.value), tail);
  if (!tie) return past;

  return or(past, tie) ?? past;
}

/** The columns an order is built from, most significant key first. */
function orderOf(keys: readonly SqlSort[]): (SQL | Column)[] {
  return keys.map(({ column, direction }) => (direction === "desc" ? desc(column) : asc(column)));
}

/** Options a drizzle repository is built with. */
export type DrizzleRepositoryOptions<TEntity extends Entity> = Readonly<{
  /**
   * The order a page walks in when a request does not name one; `id` ascending when
   * omitted. The `id` is appended as the tie-breaker with the direction of the last key,
   * so a default that repeats values still walks every row once.
   */
  orderBy?: OrderBy<TEntity>;
}>;

/**
 * Resolves the columns of a page order, refusing a key the table has no column for, and
 * pairs each with the cursor value it is compared against; `after` is `undefined` on the
 * first page.
 */
function sortsOf(
  table: Table,
  order: readonly Readonly<{ key: PropertyKey; direction: SortDirection }>[],
  after: readonly unknown[] | undefined,
): SqlSortKey[] {
  const columns = getTableColumns(table) as Record<string, Column>;

  return order.map(({ key, direction }, index) => {
    const column = columns[String(key)];
    if (!column) {
      throw new SpindlePaginationError(`orderBy property "${String(key)}" has no column mapping`);
    }

    return { column, direction, value: after?.[index] };
  });
}

/**
 * Base for a drizzle-backed repository.
 *
 * Reads and writes are implemented once: filters become `where` clauses, rows
 * become entities, and `findById`/`findByIds`/`findOne` come from the core
 * abstraction. An adapter supplies the two mappers, the id filter and, when a
 * request names no order, the repository's default order.
 *
 * The table is the first parameter and the entity defaults to its row type, so an
 * identity repository only has to name the table while a mapper-driven one names
 * both. The last one is what a caller may supply to create a row: it defaults to the
 * entity's insert shape, and an identity binding narrows it to the table's insert
 * model, so columns the database generates are optional at the call site.
 */
export abstract class AbstractDrizzleRepository<
  TTable extends Table,
  TEntity extends Entity = RowEntity<TTable>,
  TFilter extends EntityFilter<TEntity, DrizzleFilterValue> = EntityFilter<
    TEntity,
    DrizzleFilterValue
  >,
  TInsert extends Row = EntityInsert<TEntity>,
> extends AbstractRepository<TEntity, DrizzleContext, TFilter> {
  /** The table this repository reads and writes. */
  readonly table: TTable;

  /**
   * @param db The executor the repository starts on.
   * @param table The table it reads and writes.
   * @param options.orderBy The order a page walks in when a request does not name one;
   *   `id` ascending when omitted.
   */
  constructor(db: DrizzleDatabase, table: TTable, options: DrizzleRepositoryOptions<TEntity> = {}) {
    super({
      context: { [TRANSACTION_EXECUTOR]: db, db, isInTransaction: false },
      createTransaction: (context, work) =>
        context.db.transaction((tx) =>
          work({ [TRANSACTION_EXECUTOR]: tx, db: tx, isInTransaction: true }),
        ),
      orderBy: options.orderBy,
    });

    this.table = table;
  }

  /** The executor this repository is bound to. */
  protected get db(): DrizzleDatabase {
    return this.context.db;
  }

  /** Maps a selected row to the domain entity. */
  protected abstract toDto(row: InferSelectModel<TTable>): TEntity;

  /** Maps an entity, or a part of it, to insertable column values. */
  protected abstract toRow(
    dto: Readonly<Partial<EntityInsert<TEntity>>>,
  ): Partial<InferInsertModel<TTable>>;

  /**
   * Turns ids into a filter.
   *
   * Abstract because `TFilter` may add required fields beyond `id`, so the base
   * class cannot construct one.
   */
  abstract override idFilter(ids: readonly EntityId<TEntity>[]): TFilter;

  override async findMany(filter: Readonly<TFilter & { limit?: number }>): Promise<TEntity[]> {
    const { limit, ...criteria } = filter;

    return this.toDtos(await this.select(this.where(criteria), limit));
  }

  /**
   * One page of rows, in the order the request resolved to.
   *
   * @see {@link AbstractRepository.paginate}
   */
  protected override async fetchPage(
    request: Readonly<FetchPageRequest<TEntity, TFilter>>,
  ): Promise<TEntity[]> {
    const { where, order, after, limit } = request;
    const sorts = sortsOf(this.table, order, after);

    const scoped = and(
      where && this.where(where),
      after === undefined ? undefined : keysetAfter(sorts),
    );

    // Called on the database itself, not through a variable: the builder needs its receiver.
    const rows = await (this.db.select as unknown as () => { from(table: Table): PageQuery })()
      .from(this.source())
      .where(scoped)
      .orderBy(...orderOf(sorts))
      .limit(limit);

    return this.toDtos(rows);
  }

  /**
   * Inserts a new entity and returns the row the database reports.
   *
   * Accepts the entity's insert shape, and the adapter's own when it binds one. An
   * identity binding narrows that to the table's insert model, so an id or a timestamp
   * the database generates may be left out instead of being supplied here.
   */
  override async insert(
    dto: Readonly<TInsert> | Readonly<EntityInsert<TEntity>>,
  ): Promise<TEntity> {
    // `TInsert` is the adapter's own insert shape, which `toRow` narrows to the columns
    // the table accepts.
    const values = this.toRow(dto as Readonly<Partial<EntityInsert<TEntity>>>);
    const rows = await this.attempt(() => this.db.insert(this.source()).values(values).returning());
    const [row] = rows;

    if (!row) throw new TypeError("insert returned no row");

    return this.toDto(row as InferSelectModel<TTable>);
  }

  override async patchWhere(
    filter: Readonly<TFilter>,
    patch: EntityPatch<TEntity>,
  ): Promise<TEntity[]> {
    const sqlFilter = this.where(filter);
    if (!sqlFilter) return [];

    const rows = await this.attempt(() =>
      this.db.update(this.source()).set(this.toRow(patch)).where(sqlFilter).returning(),
    );

    return this.toDtos(rows);
  }

  override async deleteWhere(filter: Readonly<TFilter>): Promise<TEntity[]> {
    const sqlFilter = this.where(filter);
    if (!sqlFilter) return [];

    const rows = await this.attempt(() =>
      this.db.delete(this.source()).where(sqlFilter).returning(),
    );

    return this.toDtos(rows);
  }

  /** Runs a write, reporting a constraint failure as a {@link RepositoryError}. */
  protected async attempt<T>(work: () => PromiseLike<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw toRepositoryError(error);
    }
  }

  /** Counts the rows matching `filter` in the database, without loading them. */
  override async count(filter: Readonly<TFilter>): Promise<number> {
    // Called on the database itself, not through a variable: the builder needs its receiver.
    const from = (this.db.select as unknown as ProjectingSelect)({
      count: sql`count(*)`,
    }).from(this.source());
    const [row] = await from.where(this.where(filter));

    // A driver returns `count` as a bigint string, so it is coerced here rather than everywhere.
    return Number(row?.count ?? 0);
  }

  /**
   * Translates the property filter, requiring every key to map to a column.
   *
   * A value is compared by equality, by `in (...)`, by `is null`, or handed to the clause
   * builder of a {@link FilterCondition}, in that order. Because every method that takes a
   * filter goes through here, a condition works for reads and writes alike.
   *
   * Public so a custom statement can reuse the same filter semantics as the
   * inherited reads instead of rebuilding them.
   *
   * @human
   */
  where(filter: Readonly<Record<string, unknown>>): SQL | undefined {
    const columns = getTableColumns(this.table) as Record<string, Column>;

    return and(
      ...Object.entries(filter)
        .filter(([, value]) => value !== undefined)
        .map(([property, value]) => {
          const column = columns[property];
          if (!column) throw new TypeError(`filter property "${property}" has no column mapping`);
          if (isFilterCondition(value)) return value.build(column);
          if (value === null) return isNull(column);
          return Array.isArray(value) ? inArray(column, value) : eq(column, value);
        }),
    );
  }

  /**
   * The table as a plain {@link Table}.
   *
   * `TTable` narrows the mapper types; handing the unresolved generic to
   * drizzle's builders trips a conditional type that only resolves for concrete
   * tables.
   */
  protected source(): Table {
    return this.table;
  }

  /** Selects rows, re-typing them from the widened table to the mapper's row type. */
  protected async select(
    condition: SQL | undefined,
    limit?: number,
  ): Promise<InferSelectModel<TTable>[]> {
    const table = this.db.select().from(this.source());
    const rows =
      limit != null ? await table.limit(limit).where(condition) : await table.where(condition);
    return rows as InferSelectModel<TTable>[];
  }

  protected toDtos(rows: Row[]): TEntity[] {
    return rows.map((row) => this.toDto(row as InferSelectModel<TTable>));
  }
}
