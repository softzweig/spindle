import {
  type LogicalSortKey,
  type SortDirection,
  SpindlePaginationError,
} from "@softzweig/spindle-core/repository";
import {
  and,
  asc,
  type Column,
  desc,
  eq,
  getTableColumns,
  gt,
  lt,
  or,
  type SQL,
  type SQLWrapper,
  type Table,
} from "drizzle-orm";

/** A row a page query returns, keyed by the projection it selected. */
export type PageRow = Record<string, unknown>;

/** One key of a page order: the expression and the direction it is walked in. */
export type SqlSort = Readonly<{
  expression: Column | SQL;
  direction: SortDirection;
}>;

/** One key of a continued page: the expression, its direction and the cursor value compared. */
export type SqlSortKey = SqlSort & Readonly<{ value: unknown }>;

/**
 * The builder a page reads: drizzle's own, narrowed to the steps that narrow, order and
 * limit. Reached through the cast in the repositories so the shared port stays
 * dialect-neutral; `orderBy` is overloaded per dialect, which is why the shared shape
 * cannot name it.
 */
export interface PageQuery extends PromiseLike<PageRow[]> {
  where(condition: SQL | undefined): PageQuery;
  orderBy(...columns: (SQL | Column)[]): PageQuery;
  limit(count: number): PageQuery;
}

/**
 * The projection form of `select`, which every dialect's builder has.
 *
 * Every dialect's `select()` takes a projection, but naming it on {@link DrizzleDatabase}
 * would make the shared shape stricter than the databases this package drives actually
 * are.
 */
export type ProjectingSelect = (projection: Record<string, SQL | SQL.Aliased | Column>) => {
  from(table: Table): PageQuery;
};

/** Resolves an order key to a SQL expression; `undefined` falls back to the table column. */
export type SortExpressionResolver = (key: string) => Column | SQL | undefined;

/**
 * The clause a keyset page narrows by: the first key past its value, or a tie on it and the
 * next key past its value, down to the last key. Comparing the keys in order keeps pages
 * from overlapping when the leading key repeats.
 */
export function keysetAfter(keys: readonly SqlSortKey[]): SQL | undefined {
  const [key, ...rest] = keys;
  if (!key) return undefined;

  const expression: SQLWrapper = key.expression;
  const past = key.direction === "desc" ? lt(expression, key.value) : gt(expression, key.value);
  const tail = keysetAfter(rest);
  if (!tail) return past;

  const tie = and(eq(expression, key.value), tail);
  if (!tie) return past;

  return or(past, tie) ?? past;
}

/** The expressions an order is built from, most significant key first. */
export function orderOf(keys: readonly SqlSort[]): (SQL | Column)[] {
  return keys.map(({ expression, direction }) =>
    direction === "desc" ? desc(expression) : asc(expression),
  );
}

/**
 * Resolves the expressions of a page order, refusing a key the table has no column for, and
 * pairs each with the cursor value it is compared against; `after` is `undefined` on the
 * first page.
 *
 * `resolve` is for trusted internal orders that add computed expressions. Public orders
 * resolve exclusively against the table's own columns.
 */
export function sortsOf(
  table: Table,
  order: readonly LogicalSortKey[],
  after: readonly unknown[] | undefined,
  resolve?: SortExpressionResolver,
): SqlSortKey[] {
  const columns = getTableColumns(table) as Record<string, Column>;

  return order.map(({ key, direction }, index) => {
    const property = String(key);
    const column = Object.hasOwn(columns, property) ? columns[property] : undefined;
    const expression = resolve?.(property) ?? column;
    if (!expression) {
      throw new SpindlePaginationError(`orderBy property "${property}" has no column mapping`);
    }

    return { expression, direction, value: after?.[index] };
  });
}
