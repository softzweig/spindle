import z from "zod";
import type { Entity } from "./repository.js";

/** The direction a sort key is walked in. */
export type SortDirection = "asc" | "desc";

/** A value a backend can order a field by. */
type SortableValue = string | number | boolean | Date;

/**
 * The entity fields a page can be ordered by: the scalars a backend orders values of.
 *
 * Nullable, optional and composite fields stay out. Their ordering differs between
 * backends (SQL `NULLS FIRST`/`NULLS LAST`, absent fields in memory), so a page walking
 * them would not resume the way it started.
 */
export type SortableKey<TEntity extends Entity> = {
  [K in keyof TEntity]-?: TEntity[K] extends SortableValue ? K : never;
}[keyof TEntity];

/**
 * The order a page is walked in, most significant key first.
 *
 * Keys apply in the order they are given. The `id` is appended as the final tie-breaker
 * unless it is listed, with the direction of the last key, so a page never skips or
 * repeats rows that share a leading value and the scan stays in one direction.
 */
export type OrderBy<TEntity extends Entity> = Readonly<
  Partial<Record<SortableKey<TEntity>, SortDirection>>
>;

/** One key of an order: the entity field and the direction it is walked in. */
export type SortKey<TEntity extends Entity> = Readonly<{
  key: SortableKey<TEntity>;
  direction: SortDirection;
}>;

/** An order a page can be walked in. Total, because `id` is part of it. */
export type ResolvedOrder<TEntity extends Entity> = readonly SortKey<TEntity>[];

/** One key of a logical page order: the identifier a cursor records and its direction. */
export type LogicalSortKey = Readonly<{ key: PropertyKey; direction: SortDirection }>;

/** A logical page order, most significant key first. */
export type LogicalOrder = readonly LogicalSortKey[];

/** One page request: its size, where it resumes, what it matches and how it is ordered. */
export type PageRequest<TEntity extends Entity, TFilter> = Readonly<{
  /** Maximum number of items the page may hold; a positive integer. */
  limit: number;
  /** The opaque token of the page to continue; omitted for the first page. */
  cursor?: string;
  /** Which rows the page holds; omitted matches every row. */
  where?: TFilter;
  /** The order to walk in; omitted uses the repository's default order. */
  orderBy?: OrderBy<TEntity>;
}>;

/** One page of items, and the opaque token that continues it. */
export type Page<TItem> = Readonly<{
  items: readonly TItem[];
  /** The token for the next page, or `null` when this one is the last. */
  nextCursor: string | null;
}>;

/**
 * What a repository hands its `fetchPage` for one page.
 *
 * `order` is resolved and total. `after` holds one cursor value per key of `order`,
 * aligned with it, and is `undefined` for the first page.
 */
export type FetchPageRequest<TEntity extends Entity, TFilter> = Readonly<{
  where?: TFilter;
  order: ResolvedOrder<TEntity>;
  after?: readonly unknown[];
  limit: number;
}>;

/** The serialized payload of a cursor token. */
type CursorPayload = Readonly<{
  /** The order the page was read in: `[key, direction]` pairs. */
  o: readonly (readonly [string, SortDirection])[];
  /** The cursor values, aligned with `o`. */
  v: readonly unknown[];
}>;

/** One key of a decoded cursor. */
type DecodedCursorKey = Readonly<{ key: string; direction: SortDirection }>;

/** A decoded cursor: the order it was read in, and the last row's value per key. */
export type DecodedCursor = Readonly<{
  order: readonly DecodedCursorKey[];
  values: readonly unknown[];
}>;

/**
 * A page request the pagination layer refuses: a malformed cursor, a cursor read in
 * another order, an `orderBy` a backend cannot walk, or a sort value a cursor cannot carry.
 *
 * It extends `TypeError` because the caller handed a repository values it cannot page with,
 * and the named class lets a transport remap exactly these failures to a client error
 * without catching every `TypeError`.
 */
export class SpindlePaginationError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "SpindlePaginationError";
  }
}

const ID_KEY = "id";

/** The order pairs a cursor token carries: `[key, direction]`. */
const CursorOrderSchema = z.tuple([z.string(), z.enum(["asc", "desc"])]);

/** A scalar a cursor carries in JSON as it is. */
const CursorScalarSchema = z.union([z.null(), z.string(), z.number(), z.boolean()]);

/**
 * A cursor value: a scalar as it is, or a date tagged with the epoch it was written at,
 * because JSON has no date.
 */
const CursorValueSchema = z.union([
  CursorScalarSchema,
  z.strictObject({ $date: z.number() }).transform(({ $date }) => new Date($date)),
]);

/** The payload a cursor token serializes, decoded back into the cursor it carries. */
const CursorPayloadSchema = z
  .object({
    /** The order the page was read in: `[key, direction]` pairs. */
    o: z.array(CursorOrderSchema),
    /** The sort values of the last row, aligned with `o`. */
    v: z.array(CursorValueSchema),
  })
  .refine(({ o, v }) => o.length === v.length)
  .transform(
    ({ o, v }): DecodedCursor => ({
      order: o.map(([key, direction]) => ({ key, direction })),
      values: v,
    }),
  );

/**
 * Resolves the order a page walks in: the requested one, else the repository's default,
 * else `id` ascending. The `id` tie-breaker is appended when the order does not name it,
 * with the direction of the last key.
 */
export function resolveOrder<TEntity extends Entity>(
  orderBy: OrderBy<TEntity> | undefined,
  fallback: OrderBy<TEntity> | undefined,
): ResolvedOrder<TEntity> {
  const requested = sortKeys(orderBy);
  const base = requested.length > 0 ? requested : sortKeys(fallback);
  const id = ID_KEY as SortableKey<TEntity>;
  const last = base.at(-1);

  if (!last) return [{ key: id, direction: "asc" }];
  if (base.some(({ key }) => key === id)) return base;

  return [...base, { key: id, direction: last.direction }];
}

/**
 * Encodes the position after `values`, read in `order`, into the opaque token a page hands
 * back as its `nextCursor`.
 *
 * The token carries the order it was read in, so a cursor replayed against a different
 * `orderBy` is rejected instead of resuming at a place that means something else.
 */
export function encodeCursor(order: LogicalOrder, values: readonly unknown[]): string {
  const payload = JSON.stringify({
    o: order.map(({ key, direction }) => [String(key), direction]),
    v: values.map(encodeCursorValue),
  } satisfies CursorPayload);

  return Buffer.from(payload, "utf8").toString("base64url");
}

/** Decodes a cursor token produced by {@link encodeCursor}. */
export function decodeCursor(token: string): DecodedCursor {
  const payload = CursorPayloadSchema.safeParse(parseCursor(token));

  if (!payload.success) throw cursorError();

  return payload.data;
}

/**
 * Slices the rows a backend fetched into a page.
 *
 * `rows` holds up to one more than the page size, in the repository's order; anything
 * past `limit` only proves another page exists.
 */
export function toPage<TItem>(
  rows: readonly TItem[],
  limit: number,
  read: (item: TItem) => string,
): Page<TItem> {
  const items = rows.slice(0, limit);
  const last = items.at(-1);

  return { items, nextCursor: rows.length > limit && last ? read(last) : null };
}

/** The defined keys of an order, validated at runtime: the object may come from plain JavaScript. */
function sortKeys<TEntity extends Entity>(order: OrderBy<TEntity> | undefined): SortKey<TEntity>[] {
  if (!order) return [];

  return Object.entries(order as Record<string, unknown>)
    .filter(([, direction]) => direction !== undefined)
    .map(([key, direction]) => {
      if (direction !== "asc" && direction !== "desc") {
        throw new SpindlePaginationError(
          `orderBy direction for "${key}" must be "asc" or "desc", got ${String(direction)}`,
        );
      }

      return { key: key as SortableKey<TEntity>, direction };
    });
}

/** A cursor value as JSON can carry it: scalars as they are, dates as a tag. */
function encodeCursorValue(value: unknown): unknown {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new SpindlePaginationError("cannot page on an invalid date");
    }

    return { $date: value.getTime() };
  }

  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new SpindlePaginationError(`cannot page on the number ${value}`);
  }

  const scalar = CursorScalarSchema.safeParse(value);

  if (scalar.success) return scalar.data;

  throw new SpindlePaginationError(`cannot page on a value of type ${typeof value}`);
}

/** The error a token or payload that is not a cursor reports. */
function cursorError(): SpindlePaginationError {
  return new SpindlePaginationError("cursor is not a valid page token");
}

/** Parses the base64url JSON payload a token carries. */
function parseCursor(token: string): unknown {
  try {
    return JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    throw cursorError();
  }
}
