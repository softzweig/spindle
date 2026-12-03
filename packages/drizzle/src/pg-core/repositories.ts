import type {
  Entity,
  EntityFilter,
  EntityId,
  EntityInsert,
} from "@softzweig/spindle-core/repository";
import type { InferInsertModel, InferSelectModel } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { DrizzleFilterValue } from "../filter.js";
import {
  AbstractDrizzleRepository,
  type DrizzleDatabase,
  type DrizzlePaging,
  pagingById,
  type RowEntity,
} from "../repository.js";

type PostgresIdentityFilter<TTable extends PgTable> = EntityFilter<
  RowEntity<TTable>,
  DrizzleFilterValue
>;

/**
 * Postgres binding for entities whose DTO is exactly their table row, so both
 * mappers are the identity and the column map is derived from the table.
 *
 * One generic class replaces a subclass per entity: the table is the only thing
 * an entity has to supply, and `withContext` is inherited rather than overridden.
 * A repository can narrow or extend its filter through `TFilter`; it defaults to
 * {@link EntityFilter} with SQL extension values and `FilterCondition` values.
 *
 * Pages by the row id, which is the ordering an identity binding can assume; the
 * constructor also takes a `DrizzlePaging` spec for anything else.
 */
export class PostgresRepository<
  TTable extends PgTable,
  TEntity extends Entity = RowEntity<TTable>,
  TFilter extends EntityFilter<TEntity, DrizzleFilterValue> = EntityFilter<
    TEntity,
    DrizzleFilterValue
  >,
  TCursor = EntityId<TEntity>,
> extends AbstractDrizzleRepository<TTable, TEntity, TFilter, TCursor, InferInsertModel<TTable>> {
  /**
   * Binds the identity repository for `table`.
   *
   * The paging spec decides the entity and the cursor: one typed for a narrower entity
   * yields a repository of that entity instead of the row widened by `Entity`. Without
   * one, the entity is {@link RowEntity} of the table.
   */
  static of<
    TTable extends PgTable,
    TFilter extends PostgresIdentityFilter<TTable> = PostgresIdentityFilter<TTable>,
    TEntity extends Entity = RowEntity<TTable>,
    TCursor = EntityId<TEntity>,
  >(
    db: DrizzleDatabase,
    table: TTable,
    paging: (table: TTable) => DrizzlePaging<TEntity, TCursor> = (table) =>
      pagingById<TEntity>(table) as DrizzlePaging<TEntity, TCursor>,
  ): PostgresRepository<
    TTable,
    TEntity,
    TFilter & EntityFilter<TEntity, DrizzleFilterValue>,
    TCursor
  > {
    return new PostgresRepository(db, table, paging(table));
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
