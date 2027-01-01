import { Column, is, SQL, sql } from "drizzle-orm";

/** The text search configuration used when a request or subject does not name one. */
export const DEFAULT_SEARCH_CONFIG = "simple";

/** A field a search subject is built from: a table column or a SQL expression returning text. */
export type SearchField = Column | SQL;

/**
 * A column map a subject factory reads: the columns it needs, keyed by name. A Drizzle table
 * satisfies it structurally, and a `pgTable` callback's columns map matches it directly.
 */
export type SearchColumns<TKey extends string = string> = Readonly<Record<TKey, Column>>;

/** The column keys a subject factory reads: the key union itself, or a columns object's keys. */
type SearchColumnKeys<TShape> = TShape extends string ? TShape : Extract<keyof TShape, string>;

/**
 * A factory binding weighted fields to a table's columns. Call it with the table or its
 * columns to build a subject for an index helper, or pass it as the `subject` callback of
 * `search`, which supplies the table and the request's text search configuration.
 */
export type SearchSubjectFactory<TColumns extends SearchColumns = SearchColumns> = (
  columns: TColumns,
  config?: string,
) => SearchSubject;

/** The weight a search field is given, highest first. */
export type SearchWeight = "A" | "B" | "C" | "D";

/** Explicit search weights: each weight holds the fields ranked at it. */
export type WeightedSearchFields = Readonly<Partial<Record<SearchWeight, readonly SearchField[]>>>;

/** What a search subject is built from: implicit position weights or explicit weights. */
export type SearchSubjectInput = readonly SearchField[] | WeightedSearchFields;

/** Options a search subject is built with. */
export type SearchSubjectOptions = Readonly<{
  /** The text search configuration; `simple` when omitted. */
  config?: string;
}>;

/** One weighted field of a search subject, with its rank weight. */
export type SearchSubjectPart = Readonly<{ weight: SearchWeight; field: SearchField }>;

const WEIGHTS = Object.freeze<SearchWeight[]>(["A", "B", "C", "D"]);

const WEIGHT_LITERALS = Object.freeze<Record<SearchWeight, SQL>>({
  A: sql.raw("'A'"),
  B: sql.raw("'B'"),
  C: sql.raw("'C'"),
  D: sql.raw("'D'"),
});

// Pattern for a valid text search configuration name
const CONFIG_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?$/;

/**
 * A search subject: weighted fields a ranked `search` matches and ranks. One subject serves
 * every mode: `vector()` builds the weighted `tsvector` expression prefix search matches
 * and ranks with, and `text()` the concatenated text expression contains and fuzzy search
 * use. Both expressions are built lazily on first use and memoized, so one subject handed
 * to several requests or an index helper computes each expression once.
 *
 * Build one with {@link buildSearchSubject}; `buildSearchVector` and `buildSearchText` in
 * the search module remain as helpers for callers that need one expression only.
 *
 * @human
 */
export class SearchSubject {
  /** The weighted fields the subject matches and ranks, in weight order. */
  readonly parts: readonly SearchSubjectPart[];

  /** The text search configuration `vector()` embeds and prefix queries tokenize with. */
  readonly config: string;

  private readonly configSql: SQL;
  private vectorSql: SQL | undefined;
  private textSql: SQL | undefined;

  constructor(input: SearchSubjectInput, options: SearchSubjectOptions = {}) {
    this.config = options.config ?? DEFAULT_SEARCH_CONFIG;
    this.configSql = searchConfigSql(this.config);
    this.parts = searchSubjectParts(input, "search subject");
  }

  /** The weighted `tsvector` expression, built once on first call. */
  vector(): SQL {
    this.vectorSql ??= sql.join(
      this.parts.map(
        ({ weight, field }) =>
          sql`setweight(to_tsvector(${this.configSql}, coalesce(${fieldExpression(field)}, '')), ${WEIGHT_LITERALS[weight]})`,
      ),
      sql` || `,
    );

    return this.vectorSql;
  }

  /** The space-concatenated text expression, built once on first call. */
  text(): SQL {
    this.textSql ??= sql.join(
      this.parts.map(({ field }) => sql`coalesce(${fieldExpression(field)}, '')`),
      sql` || ' ' || `,
    );

    return this.textSql;
  }
}

/**
 * Builds a search subject from weighted fields, the common input for ranked `search`
 * requests and matching GIN expression indexes.
 *
 * Implicit weighting assigns A through D to the fields by position, up to four:
 *
 * ```ts
 * buildSearchSubject([locations.name, locations.formattedAddress, locations.description]);
 * ```
 *
 * Explicit weighting groups fields under the weight they receive:
 *
 * ```ts
 * buildSearchSubject({ A: [locations.name, locations.reference], B: [locations.address] });
 * ```
 *
 * Nullable fields are coalesced to an empty string before they enter an expression. Column
 * fields are referenced by column name, without a table qualifier, so the expressions work
 * in a GIN index definition, a `generatedAlwaysAs` column and `search` queries alike. The
 * text search configuration defaults to `simple` and is embedded as a constant.
 *
 * @see https://github.com/softzweig/spindle/issues/49
 * @human
 */
export function buildSearchSubject(
  input: SearchSubjectInput,
  options: SearchSubjectOptions = {},
): SearchSubject {
  return new SearchSubject(input, options);
}

/**
 * Creates a reusable subject factory from a callback that reads a table's columns: hand the
 * factory to the GIN index helpers and to `search`, so one field declaration serves every
 * mode and index.
 *
 * The type argument names the columns the callback reads, either a columns object type such
 * as a hoisted columns constant or the union of column keys:
 *
 * ```ts
 * const driverSearch = createSearchSubject<typeof driverColumns>((t) => ({
 *   A: [t.firstName, t.lastName],
 *   B: [t.reference, t.email, t.phone],
 * }));
 * ```
 *
 * ```ts
 * const nameSearch = createSearchSubject<"name" | "description">((t) => [
 *   t.name,
 *   t.description,
 * ]);
 * ```
 *
 * It must not be the table type or a type derived from it: the table definition imports the
 * factory for its index expressions, so a type argument that depends on that definition is
 * circular and TypeScript refuses to infer it. `options.config` pins the text search
 * configuration; otherwise a configuration `search` passes applies, and index declarations
 * use the default.
 *
 * @see {@link SearchColumns}, {@link SearchSubjectFactory}, {@link buildSearchSubject}
 * @human
 */
export function createSearchSubject<TShape extends string | object>(
  build: (columns: SearchColumns<SearchColumnKeys<TShape>>) => SearchSubjectInput,
  options: SearchSubjectOptions = {},
): SearchSubjectFactory<SearchColumns<SearchColumnKeys<TShape>>> {
  return (columns, config) => {
    const resolvedConfig = options.config ?? config;

    return buildSearchSubject(build(columns), resolvedConfig ? { config: resolvedConfig } : {});
  };
}

/**
 * A validated text search configuration as an SQL literal.
 *
 * PostgreSQL matches an expression index only when the configuration is a constant, not a
 * bind parameter, so the name is embedded. Identifier-only characters keep the literal
 * from carrying SQL.
 */
export function searchConfigSql(config: string): SQL {
  if (!CONFIG_PATTERN.test(config)) {
    throw new TypeError(`invalid text search configuration "${config}"`);
  }

  return sql.raw(`'${config}'`);
}

/** Resolves implicit position or explicit weight input into ordered subject parts. */
export function searchSubjectParts(
  input: SearchSubjectInput,
  subject: string,
): SearchSubjectPart[] {
  if (Array.isArray(input)) return implicitParts(input, subject);

  if (typeof input !== "object" || input === null || isSearchField(input)) {
    throw new TypeError(`${subject} expects an array of fields or a weighted field object`);
  }

  return explicitParts(input as WeightedSearchFields, subject);
}

/** Assigns A through D to implicit fields by position. */
function implicitParts(fields: readonly unknown[], subject: string): SearchSubjectPart[] {
  if (fields.length < 1) {
    throw new RangeError(`${subject} requires at least one field`);
  }

  if (fields.length > WEIGHTS.length) {
    throw new RangeError(`${subject} accepts at most four implicit fields, got ${fields.length}`);
  }

  return WEIGHTS.slice(0, fields.length).map((weight, index) => ({
    weight,
    field: assertSearchField(fields[index], `position ${index + 1}`),
  }));
}

/** Collects explicit weight groups in weight order, refusing unknown weights and empty input. */
function explicitParts(input: WeightedSearchFields, subject: string): SearchSubjectPart[] {
  const unknownWeight = Object.keys(input).find((key) => !isSearchWeight(key));
  if (unknownWeight) {
    throw new TypeError(`unknown search weight "${unknownWeight}"`);
  }

  const parts: SearchSubjectPart[] = [];
  for (const weight of WEIGHTS) {
    const fields = input[weight];
    if (!fields) continue;
    if (!Array.isArray(fields)) {
      throw new TypeError(`search weight ${weight} must be an array of fields`);
    }

    for (const field of fields) {
      parts.push({ weight, field: assertSearchField(field, `weight ${weight}`) });
    }
  }

  if (!parts.length) {
    throw new TypeError(`${subject} requires at least one field`);
  }

  return parts;
}

function assertSearchField(value: unknown, location: string): SearchField {
  if (!isSearchField(value)) {
    throw new TypeError(`search field at ${location} must be a column or a SQL expression`);
  }

  return value;
}

/**
 * Renders a field for use inside a subject expression. Columns become bare quoted names so
 * generated column definitions and expression indexes, which cannot use a table qualifier,
 * receive the same expression search queries use.
 */
export function fieldExpression(field: SearchField): SQL {
  return is(field, Column) ? sql`${sql.identifier(field.name)}` : field;
}

/** Whether a value is a field a search subject accepts. */
export function isSearchField(value: unknown): value is SearchField {
  return is(value, Column) || is(value, SQL);
}

function isSearchWeight(value: string): value is SearchWeight {
  return WEIGHTS.includes(value as SearchWeight);
}
