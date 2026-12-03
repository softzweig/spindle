import type { Column, SQL } from "drizzle-orm";
import {
  sql,
  and as sqlAnd,
  between as sqlBetween,
  eq as sqlEq,
  gt as sqlGt,
  gte as sqlGte,
  ilike as sqlIlike,
  inArray as sqlInArray,
  isNotNull as sqlIsNotNull,
  like as sqlLike,
  lt as sqlLt,
  lte as sqlLte,
  ne as sqlNe,
  notBetween as sqlNotBetween,
  notIlike as sqlNotIlike,
  notInArray as sqlNotInArray,
  notLike as sqlNotLike,
  or as sqlOr,
} from "drizzle-orm";

/** Marks a value as a condition, with a well-known symbol no JSON column can reproduce. */
const FILTER_CONDITION = Symbol.for("@softzweig/spindle-drizzle/filter-condition");

/** Builds the clause a condition stands for, from the column its filter key resolved to. */
export type ConditionBuilder = (column: Column) => SQL;

/**
 * A filter value that builds its own clause from the column its filter key resolved to, so
 * `{ key: ilike("%.png") }` reads as `"key" ilike $1`. The symbol brand keeps a plain
 * `{ build }` object from passing for one.
 */
export type FilterCondition = Readonly<{
  [FILTER_CONDITION]: true;
  build: ConditionBuilder;
}>;

/** A value a drizzle repository accepts in a filter: a raw `SQL` template or a condition. */
export type DrizzleFilterValue = SQL | FilterCondition;

/** Wraps any clause builder as a filter value. */
export function condition(build: ConditionBuilder): FilterCondition {
  return { [FILTER_CONDITION]: true, build };
}

/** Narrows a filter value to a condition. */
export function isFilterCondition(value: unknown): value is FilterCondition {
  if (typeof value !== "object" || value === null) return false;

  return (value as { [FILTER_CONDITION]?: unknown })[FILTER_CONDITION] === true;
}

/** @see {@link sqlAnd}, {@link FilterCondition} */
export function and(...conditions: readonly FilterCondition[]): FilterCondition {
  return condition(
    (column) => sqlAnd(...conditions.map((part) => part.build(column))) ?? sql`true`,
  );
}

/** @see {@link sqlOr}, {@link FilterCondition} */
export function or(...conditions: readonly FilterCondition[]): FilterCondition {
  return condition(
    (column) => sqlOr(...conditions.map((part) => part.build(column))) ?? sql`false`,
  );
}

/** @see {@link sqlEq}, {@link FilterCondition} */
export function eq(value: unknown): FilterCondition {
  return condition((column) => sqlEq(column, value));
}

/** @see {@link sqlNe}, {@link FilterCondition} */
export function ne(value: unknown): FilterCondition {
  return condition((column) => sqlNe(column, value));
}

/** @see {@link sqlGt}, {@link FilterCondition} */
export function gt(value: unknown): FilterCondition {
  return condition((column) => sqlGt(column, value));
}

/** @see {@link sqlGte}, {@link FilterCondition} */
export function gte(value: unknown): FilterCondition {
  return condition((column) => sqlGte(column, value));
}

/** @see {@link sqlLt}, {@link FilterCondition} */
export function lt(value: unknown): FilterCondition {
  return condition((column) => sqlLt(column, value));
}

/** @see {@link sqlLte}, {@link FilterCondition} */
export function lte(value: unknown): FilterCondition {
  return condition((column) => sqlLte(column, value));
}

/** @see {@link sqlBetween}, {@link FilterCondition} */
export function between(low: unknown, high: unknown): FilterCondition {
  return condition((column) => sqlBetween(column, low, high));
}

/** @see {@link sqlNotBetween}, {@link FilterCondition} */
export function notBetween(low: unknown, high: unknown): FilterCondition {
  return condition((column) => sqlNotBetween(column, low, high));
}

/** @see {@link sqlLike}, {@link FilterCondition} */
export function like(pattern: string): FilterCondition {
  return condition((column) => sqlLike(column, pattern));
}

/** @see {@link sqlNotLike}, {@link FilterCondition} */
export function notLike(pattern: string): FilterCondition {
  return condition((column) => sqlNotLike(column, pattern));
}

/** Postgres only. @see {@link sqlIlike}, {@link FilterCondition} */
export function ilike(pattern: string): FilterCondition {
  return condition((column) => sqlIlike(column, pattern));
}

/** Postgres only. @see {@link sqlNotIlike}, {@link FilterCondition} */
export function notIlike(pattern: string): FilterCondition {
  return condition((column) => sqlNotIlike(column, pattern));
}

/** @see {@link sqlInArray}, {@link FilterCondition} */
export function oneOf(values: readonly unknown[]): FilterCondition {
  return condition((column) => sqlInArray(column, [...values]));
}

/** @see {@link sqlNotInArray}, {@link FilterCondition} */
export function noneOf(values: readonly unknown[]): FilterCondition {
  return condition((column) => sqlNotInArray(column, [...values]));
}

/** @see {@link sqlIsNotNull}, {@link FilterCondition} */
export function isNotNull(): FilterCondition {
  return condition((column) => sqlIsNotNull(column));
}
