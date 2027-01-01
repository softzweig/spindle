import { Column, is, SQL, sql } from "drizzle-orm";

/** The text search configuration used when a request or builder does not name one. */
export const DEFAULT_SEARCH_CONFIG = "simple";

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

type SearchVectorPart = Readonly<{ weight: SearchWeight; field: SearchField }>;

const WEIGHTS = Object.freeze<SearchWeight[]>(["A", "B", "C", "D"]);

const WEIGHT_LITERALS = Object.freeze<Record<SearchWeight, SQL>>({
  A: sql.raw("'A'"),
  B: sql.raw("'B'"),
  C: sql.raw("'C'"),
  D: sql.raw("'D'"),
});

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
  const parts = searchVectorParts(input).map(
    ({ weight, field }) =>
      sql`setweight(to_tsvector(${configSql}, coalesce(${fieldExpression(field)}, '')), ${WEIGHT_LITERALS[weight]})`,
  );

  return sql.join(parts, sql` || `);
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

/** Builds the prefix-aware, AND-combined `tsquery` expression for the given tokens. */
export function toTsQuery(config: string, tokens: readonly string[]): SQL {
  const queryText = tokens.map((token) => `${token}:*`).join(" & ");

  return sql`to_tsquery(${searchConfigSql(config)}, ${queryText})`;
}

/** Resolves implicit position or explicit weight input into ordered vector parts. */
function searchVectorParts(input: SearchVectorInput): SearchVectorPart[] {
  if (Array.isArray(input)) return implicitParts(input);

  if (typeof input !== "object" || input === null || isSearchField(input)) {
    throw new TypeError("buildSearchVector expects an array of fields or a weighted field object");
  }

  return explicitParts(input as WeightedSearchFields);
}

/** Assigns A through D to implicit fields by position. */
function implicitParts(fields: readonly unknown[]): SearchVectorPart[] {
  if (fields.length < 1) {
    throw new RangeError("buildSearchVector requires at least one field");
  }

  if (fields.length > WEIGHTS.length) {
    throw new RangeError(
      `buildSearchVector accepts at most four implicit fields, got ${fields.length}`,
    );
  }

  return WEIGHTS.slice(0, fields.length).map((weight, index) => ({
    weight,
    field: assertSearchField(fields[index], `position ${index + 1}`),
  }));
}

/** Collects explicit weight groups in weight order, refusing unknown weights and empty input. */
function explicitParts(input: WeightedSearchFields): SearchVectorPart[] {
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
    throw new TypeError("buildSearchVector requires at least one field");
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
