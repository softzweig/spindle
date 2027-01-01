import { Column, is, SQL, sql } from "drizzle-orm";
import { type IndexBuilder, index } from "drizzle-orm/pg-core";

/** The text search configuration used when a request or builder does not name one. */
export const DEFAULT_SEARCH_CONFIG = "simple";

/** Tokens shorter than this are ignored by fuzzy search; `pg_trgm` cannot index them. */
const MIN_FUZZY_TOKEN_LENGTH = 3;

/** A field a search vector is built from: a table column or a SQL expression returning text. */
export type SearchField = Column | SQL;

/** The weight a search field is given, highest first. */
export type SearchWeight = "A" | "B" | "C" | "D";

/** Explicit search weights: each weight holds the fields ranked at it. */
export type WeightedSearchFields = Readonly<Partial<Record<SearchWeight, readonly SearchField[]>>>;

/** What a search vector is built from: implicit position weights or explicit weights. */
export type SearchVectorInput = readonly SearchField[] | WeightedSearchFields;

/** Options a search vector is built with. */
export type SearchVectorOptions = Readonly<{
  /** The text search configuration; `simple` when omitted. */
  config?: string;
}>;

/** One weighted field of a search vector or text expression, with its rank weight. */
export type SearchVectorPart = Readonly<{ weight: SearchWeight; field: SearchField }>;

const WEIGHTS = Object.freeze<SearchWeight[]>(["A", "B", "C", "D"]);

const WEIGHT_LITERALS = Object.freeze<Record<SearchWeight, SQL>>({
  A: sql.raw("'A'"),
  B: sql.raw("'B'"),
  C: sql.raw("'C'"),
  D: sql.raw("'D'"),
});

// Relative influence of each weight in contains and fuzzy ranking, matching ts_rank defaults
const WEIGHT_FACTORS = Object.freeze<Record<SearchWeight, number>>({
  A: 1,
  B: 0.4,
  C: 0.2,
  D: 0.1,
});

/**
 * Weighted fields a `buildSearchText` expression carries, so `search` ranks by the same
 * weights used to build the text without requiring callers to pass `weights` again.
 */
const SEARCH_TEXT_PARTS = new WeakMap<SQL, readonly SearchVectorPart[]>();

// Pattern for a valid text search configuration name
const CONFIG_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?$/;

// Pattern for a valid search token (letters and numbers, Unicode-aware)
const WORD_PATTERN = /[\p{L}\p{N}]+/gu;

/**
 * Builds a weighted PostgreSQL `tsvector` expression from table fields, for ranked
 * `search` queries and matching GIN expression indexes.
 *
 * Implicit weighting assigns A through D to the fields by position, up to four:
 *
 * ```ts
 * buildSearchVector([locations.name, locations.formattedAddress, locations.description]);
 * ```
 *
 * Explicit weighting groups fields under the weight they receive:
 *
 * ```ts
 * buildSearchVector({ A: [locations.name, locations.reference], B: [locations.address] });
 * ```
 *
 * Nullable fields are coalesced to an empty string before they enter a vector. Column
 * fields are referenced by column name, without a table qualifier, so the expression works
 * in a GIN index definition, a `generatedAlwaysAs` column and `search` queries alike. The
 * text search configuration defaults to `simple` and is embedded as a constant.
 *
 * @see https://github.com/softzeig/spindle/issues/41
 * @human
 */
export function buildSearchVector(
  fields: readonly SearchField[],
  options?: SearchVectorOptions,
): SQL;
export function buildSearchVector(
  weights: WeightedSearchFields,
  options?: SearchVectorOptions,
): SQL;
export function buildSearchVector(
  input: SearchVectorInput,
  options: SearchVectorOptions = {},
): SQL {
  const { config = DEFAULT_SEARCH_CONFIG } = options;
  const configSql = searchConfigSql(config);
  const parts = searchVectorParts(input, "buildSearchVector").map(
    ({ weight, field }) =>
      sql`setweight(to_tsvector(${configSql}, coalesce(${fieldExpression(field)}, '')), ${WEIGHT_LITERALS[weight]})`,
  );

  return sql.join(parts, sql` || `);
}

/**
 * Builds a non-null PostgreSQL text expression from table fields, for `contains` and `fuzzy`
 * `search` requests and matching GIN `gin_trgm_ops` expression indexes.
 *
 * Fields are coalesced to empty strings and concatenated with spaces, and carry the same
 * weights `buildSearchVector` assigns: implicit weighting assigns A through D to the fields
 * by position, up to four, and explicit weighting groups fields under the weight they
 * receive:
 *
 * ```ts
 * buildSearchText([locations.name, locations.formattedAddress]);
 * buildSearchText({ A: [locations.name], C: [locations.description] });
 * ```
 *
 * Weights do not change the concatenated text; `search` uses them to rank matches per field
 * for `mode: "contains"` and `mode: "fuzzy"`. Column fields are referenced by bare column
 * name, so an expression index, a `generatedAlwaysAs` column and a `search` query produce the
 * same expression. Text search configurations do not apply to these modes.
 *
 * @important
 * Contains and fuzzy matching are meant for short fields: substring checks and `pg_trgm`
 * similarity cost grow with the length of the text, so prefer `buildSearchVector` for long
 * content such as bodies and descriptions and keep these targets small and selective.
 *
 * @see https://github.com/softzeig/spindle/issues/44
 * @human
 */
export function buildSearchText(fields: readonly SearchField[]): SQL;
export function buildSearchText(weights: WeightedSearchFields): SQL;
export function buildSearchText(input: SearchVectorInput): SQL {
  const parts = searchVectorParts(input, "buildSearchText");
  const expression = sql.join(
    parts.map(({ field }) => sql`coalesce(${fieldExpression(field)}, '')`),
    sql` || ' ' || `,
  );
  SEARCH_TEXT_PARTS.set(expression, parts);

  return expression;
}

/** The relative influence of a search weight in contains and fuzzy ranking, matching `ts_rank`. */
export function searchWeightFactor(weight: SearchWeight): number {
  return WEIGHT_FACTORS[weight];
}

/**
 * Resolves weighted fields for contains and fuzzy ranking: explicit request weights when
 * present, otherwise the fields a `buildSearchText` expression carries.
 *
 * @human
 */
export function searchRankingParts(
  weights: SearchVectorInput | undefined,
  text: SearchField,
): readonly SearchVectorPart[] | undefined {
  if (weights !== undefined) return searchVectorParts(weights, "search weights");
  if (!is(text, SQL)) return undefined;

  return SEARCH_TEXT_PARTS.get(text);
}

/**
 * Builds a Drizzle GIN index definition for a trigram text search expression.
 *
 * One index over the request's `text` expression (or the generated text column it reads)
 * serves both contains and fuzzy requests. The index requires the `pg_trgm` extension, whereas
 * `contains` matching itself works without the extension (but is recommended).
 *
 * @see https://github.com/softzeig/spindle/issues/44
 * @human
 */
export function searchTextIndex(name: string, expression: SearchField): IndexBuilder {
  return index(name).using("gin", sql`(${searchIndexExpression(expression)}) gin_trgm_ops`);
}

/**
 * Builds a Drizzle GIN index definition for a `tsvector` search expression.
 *
 * Use the same `buildSearchVector` expression as the `search` request, or wrap an existing
 * `tsvector` column with `sql` so it is treated as an index expression.
 *
 * @see https://github.com/softzeig/spindle/issues/44
 * @human
 */
export function searchVectorIndex(name: string, expression: SearchField): IndexBuilder {
  return index(name).using("gin", sql`(${searchIndexExpression(expression)})`);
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

/** Splits a user search string into lowercased tokens, dropping punctuation and operators. */
export function searchTokens(query: string): string[] {
  const normalized = query.normalize("NFC");

  return (normalized.match(WORD_PATTERN) ?? []).map((token) => token.toLowerCase());
}

/** Splits a user search string into tokens fuzzy search can index, dropping short tokens. */
export function fuzzySearchTokens(query: string): string[] {
  return searchTokens(query).filter((token) => Array.from(token).length >= MIN_FUZZY_TOKEN_LENGTH);
}

/** Builds the prefix-aware, AND-combined `tsquery` expression for the given tokens. */
export function toTsQuery(config: string, tokens: readonly string[]): SQL {
  const queryText = tokens.map((token) => `${token}:*`).join(" & ");

  return sql`to_tsquery(${searchConfigSql(config)}, ${queryText})`;
}

/** Resolves implicit position or explicit weight input into ordered vector parts. */
function searchVectorParts(input: SearchVectorInput, subject: string): SearchVectorPart[] {
  if (Array.isArray(input)) return implicitParts(input, subject);

  if (typeof input !== "object" || input === null || isSearchField(input)) {
    throw new TypeError(`${subject} expects an array of fields or a weighted field object`);
  }

  return explicitParts(input as WeightedSearchFields, subject);
}

/** Assigns A through D to implicit fields by position. */
function implicitParts(fields: readonly unknown[], subject: string): SearchVectorPart[] {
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
function explicitParts(input: WeightedSearchFields, subject: string): SearchVectorPart[] {
  const unknownWeight = Object.keys(input).find((key) => !isSearchWeight(key));
  if (unknownWeight) {
    throw new TypeError(`unknown search weight "${unknownWeight}"`);
  }

  const parts: SearchVectorPart[] = [];
  for (const weight of WEIGHTS) {
    const fields = input[weight];
    if (fields === undefined) continue;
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

function searchIndexExpression(expression: unknown): SQL {
  if (!isSearchField(expression)) {
    throw new TypeError("search index expression must be a column or a SQL expression");
  }

  return fieldExpression(expression);
}

/**
 * Renders a field for use inside the vector expression. Columns become bare quoted names so
 * generated column definitions and expression indexes, which cannot use a table qualifier,
 * receive the same expression search queries use.
 */
function fieldExpression(field: SearchField): SQL {
  return is(field, Column) ? sql`${sql.identifier(field.name)}` : field;
}

function isSearchField(value: unknown): value is SearchField {
  return is(value, Column) || is(value, SQL);
}

function isSearchWeight(value: string): value is SearchWeight {
  return WEIGHTS.includes(value as SearchWeight);
}
