import type { Entity, EntityPatch } from "@softzweig/spindle-core/repository";
import { type Column, type SQL, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

/** Marks a value as a JSON merge operation. */
const MERGE_JSON = Symbol.for("@softzweig/spindle-drizzle/merge-json");

/** How deeply a JSON merge recurses into plain nested objects. */
export type MergeJsonOptions = Readonly<{
  /**
   * How many object levels are merged starting at this wrapper.
   *
   * `1`, the default, merges the top-level keys and replaces nested objects as a whole.
   * `2` also merges one nested level, and so on. Nested `mergeJson` wrappers always merge
   * their own object. `Infinity` recurses as deep as the patch goes.
   */
  depth?: number;
}>;

/** A value that merges into a JSON column instead of replacing it. */
export type MergeJson<T> = Readonly<{
  [MERGE_JSON]: true;
  readonly value: T;
  readonly options?: MergeJsonOptions;
}>;

/** A patch accepted by the repository patch methods, including `mergeJson` values. */
export type JsonPatch<TTable extends PgTable, TEntity extends Entity> =
  | EntityPatch<TEntity>
  | JsonPatchFields<TTable, TEntity>
  | MergeJson<MergeJsonPatchFields<TTable, TEntity>>;

type JsonPatchFields<TTable extends PgTable, TEntity extends Entity> = Readonly<{
  [K in keyof Omit<TEntity, "id">]?: K extends JsonColumnKey<TTable>
    ? TEntity[K] | MergeJson<MergeJsonFields<TEntity[K]>>
    : TEntity[K];
}>;

type MergeJsonPatchFields<TTable extends PgTable, TEntity extends Entity> = Readonly<{
  [K in keyof Omit<TEntity, "id">]?: K extends JsonColumnKey<TTable>
    ? TEntity[K] | MergeJsonFields<TEntity[K]> | MergeJson<MergeJsonFields<TEntity[K]>>
    : TEntity[K];
}>;

type MergeJsonFields<TValue> = unknown extends TValue
  ? Record<string, unknown>
  : TValue extends readonly unknown[]
    ? never
    : TValue extends object
      ? { [K in keyof TValue]?: MergeJsonField<TValue[K]> }
      : never;

type MergeJsonField<TValue> = unknown extends TValue
  ? unknown
  : TValue extends readonly unknown[]
    ? TValue
    : TValue extends object
      ? MergeJsonFields<TValue> | MergeJson<MergeJsonFields<TValue>>
      : TValue;

type TableColumns<TTable extends PgTable> = TTable["_"]["columns"];

type JsonColumnKey<TTable extends PgTable> = {
  [K in keyof TableColumns<TTable>]-?: TableColumns<TTable>[K]["_"]["columnType"] extends
    | "PgJsonb"
    | "PgJson"
    ? K
    : never;
}[keyof TableColumns<TTable>] &
  string;

type MergeObjectInput = Readonly<{
  base: SQL;
  patch: Record<string, unknown>;
  depth: number;
}>;

type ReplaceObjectInput = Readonly<{
  base: SQL;
  patch: Record<string, unknown>;
}>;

type MergeJsonExpressionInput = Readonly<{
  column: Column;
  property: string;
  value: unknown;
  options?: MergeJsonOptions;
}>;

type ObjectChild = Readonly<{
  key: string;
  expression: SQL;
}>;

/**
 * Wraps a JSON object as a merge operation for `patch` and `patchWhere`.
 *
 * Using this operation in conjunction  with `patch` and `patchWhere` allows for deep merging
 * of JSON objects in PostgreSQL columns without the overarching possibility of major race
 * conditions (chance is effectively zero, concurrent merges do NOT silently lose keys).*
 * Under stricter isolation, a concurrent writer may fail with a serialization error and should
 * be retried.
 *
 * _\* Backed by the [concurrent merge integration tests](https://github.com/softzweig/spindle/blob/main/packages/drizzle/test/pg-core/repositories.integration.test.ts)._
 *
 * @example
 * ```ts
 * // metadata is { theme: "light", flags: ["draft"] }
 * await documents.patch(id, {
 *   metadata: mergeJson({ theme: "dark" }),
 * });
 * // metadata is now { theme: "dark", flags: ["draft"] }
 *
 * // Nested wrappers merge at their own path; plain nested objects are replaced.
 * await documents.patch(id, {
 *   metadata: mergeJson({ profile: mergeJson({ name: "Grace" }) }),
 * });
 *
 * // Merge nested objects without wrapping each one by raising the depth.
 * await documents.patch(id, {
 *   metadata: mergeJson({ profile: { name: "Grace" } }, { depth: 2 }),
 * });
 *
 * // `Infinity` recurses through every nested object the patch touches.
 * await documents.patch(id, {
 *   metadata: mergeJson(
 *     { profile: { links: { website: "https://grace.dev" } } },
 *     { depth: Infinity },
 *   ),
 * });
 *
 * // Wrap the whole patch to merge several JSON columns at once.
 * await documents.patch(
 *   id,
 *   mergeJson({ title: "Final", metadata: mergeJson({ theme: "dark" }) }),
 * );
 * ```
 *
 *
 * @see {@link mergeJsonDeep} for an unbounded merge depth without options.
 * @see [Read: How merging JSON works with \@softzweig/spindle-drizzle/pg-core](https://github.com/softzweig/spindle/tree/main/packages/drizzle#merging-json)
 *
 * @human
 */
export function mergeJson<const T>(value: T, options?: MergeJsonOptions): MergeJson<T> {
  return { [MERGE_JSON]: true, value, options };
}

/**
 * Wraps a JSON object as a merge operation that recurses through every nested object.
 *
 * Shorthand for `mergeJson(value, { depth: Infinity })`.
 *
 * @see {@link mergeJson}
 */
export function mergeJsonDeep<const T>(value: T): MergeJson<T> {
  return mergeJson(value, { depth: Number.POSITIVE_INFINITY });
}

/** Whether a value was created by {@link mergeJson}. */
export function isMergeJson(value: unknown): value is MergeJson<unknown> {
  if (typeof value !== "object" || value === null) return false;

  return (value as { [MERGE_JSON]?: unknown })[MERGE_JSON] === true;
}

/** Whether a JSON value contains a nested `mergeJson` wrapper. */
export function containsMergeJson(value: unknown, stack = new Set<object>()): boolean {
  if (isMergeJson(value)) return true;
  if (!Array.isArray(value) && !isJsonObject(value)) return false;
  if (stack.has(value)) return false;

  stack.add(value);
  const found = Array.isArray(value)
    ? value.some((child) => containsMergeJson(child, stack))
    : Object.values(value).some((child) => containsMergeJson(child, stack));
  stack.delete(value);

  return found;
}

/** Whether a column stores JSON, either as `jsonb` or plain `json`. */
export function isJsonColumn(column: Column): boolean {
  return column.columnType === "PgJsonb" || column.columnType === "PgJson";
}

/** Validates the merge depth from the options, defaulting to a shallow merge. */
export function mergeJsonDepth(options: MergeJsonOptions = {}): number {
  const { depth = 1 } = options;

  if (depth !== Number.POSITIVE_INFINITY && (!Number.isInteger(depth) || depth < 1)) {
    throw new RangeError(`JSON merge depth must be a positive integer or Infinity, got ${depth}`);
  }

  return depth;
}

/**
 * Builds the SQL expression that applies a JSON patch to a column.
 *
 * A `mergeJson` wrapper merges its object into the current value. Plain objects replace
 * the current value, while nested `mergeJson` wrappers merge at their own paths. A plain
 * `json` column is cast to `jsonb` and back, since PostgreSQL merges `jsonb` values
 * natively. Every patch key and value is bound as a parameter; the column identifier comes
 * from the table metadata.
 */
export function mergeJsonExpression({
  column,
  property,
  value,
  options,
}: MergeJsonExpressionInput): SQL {
  validateMergeJson(value, property);

  const identifier = sql`${sql.identifier(column.name)}`;
  const castsThroughJsonb = column.columnType === "PgJson";
  const columnValue = castsThroughJsonb ? sql`(${identifier})::jsonb` : identifier;

  let expression: SQL;

  if (isMergeJson(value)) {
    const patch = value.value;
    if (!isJsonObject(patch)) {
      throw new TypeError(`JSON patch for "${property}" must be a plain object`);
    }

    const depth = mergeJsonDepth({ depth: value.options?.depth ?? options?.depth });
    expression = mergeObject({ base: asObject(columnValue), patch, depth });
  } else if (isJsonObject(value)) {
    expression = replaceObject({ base: columnValue, patch: value });
  } else {
    throw new TypeError(`JSON patch for "${property}" must be a plain object`);
  }

  return castsThroughJsonb ? sql`(${expression})::json` : expression;
}

/** Validates nested wrappers, rejects cycles and rejects mergeJson inside arrays. */
function validateMergeJson(
  value: unknown,
  property: string,
  stack = new Set<object>(),
  inArray = false,
): void {
  if (isMergeJson(value)) {
    if (inArray) {
      throw new TypeError("JSON patch cannot contain mergeJson inside an array");
    }

    if (!isJsonObject(value.value)) {
      throw new TypeError(`JSON patch for "${property}" must be a plain object`);
    }

    if (stack.has(value)) {
      throw new TypeError("JSON patch value is not JSON serializable");
    }

    stack.add(value);
    validateMergeJson(value.value, property, stack);
    stack.delete(value);

    return;
  }

  if (Array.isArray(value) || isJsonObject(value)) {
    if (stack.has(value)) {
      throw new TypeError("JSON patch value is not JSON serializable");
    }

    stack.add(value);
    const children = Array.isArray(value) ? value : Object.values(value);
    for (const child of children) {
      validateMergeJson(child, property, stack, Array.isArray(value) || inArray);
    }
    stack.delete(value);
  }
}

/** A SQL expression that turns a jsonb value into an object, treating anything else as `{}`. */
function asObject(value: SQL): SQL {
  return sql`(case when jsonb_typeof(${value}) = 'object' then ${value} else '{}'::jsonb end)`;
}

/** Binds a JSON value as a jsonb parameter. */
function jsonValue(value: unknown): SQL {
  let serialized: string | undefined;

  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new TypeError("JSON patch value is not JSON serializable", { cause: error });
  }

  if (serialized === undefined) {
    throw new TypeError("JSON patch value is not JSON serializable");
  }

  return sql`${serialized}::jsonb`;
}

/**
 * Merges a patch object into an expression already known to produce an object.
 */
function mergeObject({ base, patch, depth }: MergeObjectInput): SQL {
  const replaced: [string, unknown][] = [];
  const children: ObjectChild[] = [];

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;

    if (isMergeJson(value)) {
      const nested = value.value;
      if (!isJsonObject(nested)) {
        throw new TypeError("JSON patch must be a plain object");
      }

      const childDepth = value.options?.depth ?? Math.max(1, depth - 1);
      children.push({
        key,
        expression: mergeObject({
          base: asObject(sql`(${base}) -> ${key}::text`),
          patch: nested,
          depth: mergeJsonDepth({ depth: childDepth }),
        }),
      });
      continue;
    }

    if (isJsonObject(value)) {
      if (depth > 1) {
        children.push({
          key,
          expression: mergeObject({
            base: asObject(sql`(${base}) -> ${key}::text`),
            patch: value,
            depth: depth - 1,
          }),
        });
      } else if (containsMergeJson(value)) {
        children.push({
          key,
          expression: replaceObject({
            base: sql`(${base}) -> ${key}::text`,
            patch: value,
          }),
        });
      } else {
        replaced.push([key, value]);
      }
      continue;
    }

    replaced.push([key, value]);
  }

  const withReplaced = replaced.length
    ? sql`${base} || ${jsonValue(Object.fromEntries(replaced))}`
    : base;

  return children.reduce(
    (expression, child) =>
      sql`${expression} || jsonb_build_object(${child.key}::text, ${child.expression})`,
    withReplaced,
  );
}

/**
 * Builds an object expression from a patch object, dropping keys not present in the patch.
 * Nested merge wrappers still merge against the existing value at their path.
 */
function replaceObject({ base, patch }: ReplaceObjectInput): SQL {
  const args: SQL[] = [];

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;

    let expression: SQL;

    if (isMergeJson(value)) {
      const nested = value.value;
      if (!isJsonObject(nested)) {
        throw new TypeError("JSON patch must be a plain object");
      }

      expression = mergeObject({
        base: asObject(sql`(${base}) -> ${key}::text`),
        patch: nested,
        depth: mergeJsonDepth({ depth: value.options?.depth }),
      });
    } else if (isJsonObject(value) && containsMergeJson(value)) {
      expression = replaceObject({
        base: sql`(${base}) -> ${key}::text`,
        patch: value,
      });
    } else {
      expression = jsonValue(value);
    }

    args.push(sql`${key}::text`, expression);
  }

  if (args.length === 0) return sql`'{}'::jsonb`;

  return sql`jsonb_build_object(${sql.join(args, sql`, `)})`;
}

/** Whether a value is a plain JSON object rather than an array, null or a class instance. */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;

  const prototype = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
}
