import { type SQL, sql } from "drizzle-orm";
import { type IndexBuilder, index } from "drizzle-orm/pg-core";
import {
  buildSearchSubject,
  fieldExpression,
  isSearchField,
  type SearchField,
  SearchSubject,
  type SearchSubjectInput,
  type SearchSubjectOptions,
  type SearchWeight,
  searchConfigSql,
} from "./search.subject.js";

/** Tokens shorter than this are ignored by fuzzy search; `pg_trgm` cannot index them. */
const MIN_FUZZY_TOKEN_LENGTH = 3;

// Relative influence of each weight in contains and fuzzy ranking, matching ts_rank defaults
const WEIGHT_FACTORS = Object.freeze<Record<SearchWeight, number>>({
  A: 1,
  B: 0.4,
  C: 0.2,
  D: 0.1,
});

// Pattern for a valid search token (letters and numbers, Unicode-aware)
const WORD_PATTERN = /[\p{L}\p{N}]+/gu;

/**
 * Builds a weighted PostgreSQL `tsvector` expression from table fields, for ranked prefix
 * search queries and matching GIN expression indexes. Shorthand for
 * `buildSearchSubject(input, options).vector()`.
 *
 * @see {@link buildSearchSubject}, {@link SearchSubject}
 * @see https://github.com/softzweig/spindle/issues/41
 * @human
 */
export function buildSearchVector(
  input: SearchSubjectInput,
  options: SearchSubjectOptions = {},
): SQL {
  return buildSearchSubject(input, options).vector();
}

/**
 * Builds a non-null PostgreSQL text expression from table fields, for `contains` and `fuzzy`
 * `search` requests and matching GIN `gin_trgm_ops` expression indexes. Shorthand for
 * `buildSearchSubject(input).text()`.
 *
 * Text search configurations do not apply to this expression.
 *
 * @important
 * Contains and fuzzy matching are meant for short fields: substring checks and `pg_trgm`
 * similarity cost grow with the length of the text, so prefer `buildSearchSubject` with
 * prefix search for long content such as bodies and descriptions and keep these targets
 * small and selective.
 *
 * @see {@link buildSearchSubject}, {@link SearchSubject}
 * @see https://github.com/softzweig/spindle/issues/44
 * @human
 */
export function buildSearchText(input: SearchSubjectInput): SQL {
  return buildSearchSubject(input).text();
}

/** The relative influence of a search weight in contains and fuzzy ranking, matching `ts_rank`. */
export function searchWeightFactor(weight: SearchWeight): number {
  return WEIGHT_FACTORS[weight];
}

/**
 * Builds a Drizzle GIN index definition for a subject's text expression, or for a text
 * column or SQL expression directly.
 *
 * One index over the request's text expression (or the generated text column it reads)
 * serves both contains and fuzzy requests. The index requires the `pg_trgm` extension, whereas
 * `contains` matching itself works without the extension (but is recommended).
 *
 * @see https://github.com/softzweig/spindle/issues/44
 * @human
 */
export function searchTextIndex(name: string, target: SearchSubject | SearchField): IndexBuilder {
  const expr = target instanceof SearchSubject ? target.text() : searchIndexExpression(target);

  return index(name).using("gin", sql`(${expr}) gin_trgm_ops`);
}

/**
 * Builds a Drizzle GIN index definition for a subject's `tsvector` expression, or for a
 * `tsvector` column or SQL expression directly.
 *
 * Use a subject built like the `search` request, or wrap an existing `tsvector` column
 * with `sql` so it is treated as an index expression.
 *
 * @see https://github.com/softzweig/spindle/issues/44
 * @human
 */
export function searchVectorIndex(name: string, target: SearchSubject | SearchField): IndexBuilder {
  const expr = target instanceof SearchSubject ? target.vector() : searchIndexExpression(target);

  return index(name).using("gin", sql`(${expr})`);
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

function searchIndexExpression(expression: unknown): SQL {
  if (!isSearchField(expression)) {
    throw new TypeError("search index expression must be a column or a SQL expression");
  }

  return fieldExpression(expression);
}
