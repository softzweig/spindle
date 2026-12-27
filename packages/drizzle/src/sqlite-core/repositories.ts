import type {
  Entity,
  EntityFilter,
  EntityId,
  EntityInsert,
} from "@softzweig/spindle-core/repository";
import type { InferInsertModel, InferSelectModel } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import type { DrizzleFilterValue } from "../filter.js";
import {
  AbstractDrizzleRepository,
  type DrizzleDatabase,
  type DrizzleRepositoryOptions,
  type RowEntity,
} from "../repository.js";

type SqliteIdentityFilter<TTable extends SQLiteTable> = EntityFilter<
  RowEntity<TTable>,
  DrizzleFilterValue
>;

/**
 * SQLite binding for entities whose DTO is exactly their table row, so both
 * mappers are the identity. It differs from its Postgres counterpart only in the
 * table constraint.
 *
 * A repository can narrow or extend its filter through `TFilter`; it defaults to
 * {@link EntityFilter} with SQL extension values and `FilterCondition` values.
 *
 * Pages by the row id, which is the ordering an identity binding can assume; a default
 * order can be passed through `options.orderBy`.
 */
export class SqliteRepository<
  TTable extends SQLiteTable,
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
   * `SqliteRepository.of<typeof assets, AssetFilter, Asset>(db, assets, options)`.
   */
  static of<
    TTable extends SQLiteTable,
    TFilter extends SqliteIdentityFilter<TTable> = SqliteIdentityFilter<TTable>,
    TEntity extends Entity = RowEntity<TTable>,
  >(
    db: DrizzleDatabase,
    table: TTable,
    options: DrizzleRepositoryOptions<TEntity> = {},
  ): SqliteRepository<TTable, TEntity, TFilter & EntityFilter<TEntity, DrizzleFilterValue>> {
    return new SqliteRepository(db, table, options);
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
