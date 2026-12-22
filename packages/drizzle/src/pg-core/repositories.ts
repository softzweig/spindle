import {
  type Entity,
  type EntityFilter,
  type EntityId,
  type EntityInsert,
  RepositoryError,
} from "@softzweig/spindle-core/repository";
import { getTableColumns, type InferInsertModel, type InferSelectModel } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { DrizzleFilterValue } from "../filter.js";
import {
  AbstractDrizzleRepository,
  type DrizzleDatabase,
  type DrizzlePaging,
  pagingById,
  type RowEntity,
} from "../repository.js";
import {
  containsMergeJson,
  isJsonColumn,
  isJsonObject,
  isMergeJson,
  type JsonPatch,
  type MergeJsonOptions,
  mergeJsonExpression,
} from "./json.js";

type PatchValueInput = Readonly<{
  property: string;
  value: unknown;
  options?: MergeJsonOptions;
}>;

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
