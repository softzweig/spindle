import { type Column, is, SQL } from "drizzle-orm";
import { getTableConfig as getPgTableConfig, PgDialect, PgTable } from "drizzle-orm/pg-core";
import {
  getTableConfig as getSqliteTableConfig,
  SQLiteSyncDialect,
  type SQLiteTable,
} from "drizzle-orm/sqlite-core";

type Dialect = PgDialect | SQLiteSyncDialect;

type DrizzleTable = PgTable | SQLiteTable;

const pgDialect = new PgDialect();
const sqliteDialect = new SQLiteSyncDialect();

/**
 * Renders the SQL expression of an index the way Drizzle serializes index definitions.
 *
 * Drizzle renders columns in index expressions without a table qualifier; reusing that mode
 * keeps test DDL aligned with what drizzle-kit would emit.
 */
export function renderIndexExpression(expression: SQL): string {
  const rendered = pgDialect.sqlToQuery(expression, "indexes");
  if (rendered.params.length > 0) {
    throw new TypeError("index expression must not contain parameters");
  }

  return rendered.sql;
}

/**
 * Renders a `create table` statement from a Drizzle table definition, including generated
 * columns and defaults. This keeps test schemas defined once in Drizzle rather than
 * duplicated as SQL.
 */
export function createTableSql(table: DrizzleTable): string {
  const { dialect, name, columns, sqlite } = tableConfig(table);
  const definitions = columns.map((column) => columnDefinition(column, dialect, sqlite));

  return `create table ${dialect.escapeName(name)} (${definitions.join(", ")})`;
}

/**
 * Renders a `create index` statement for a Postgres index declared on a Drizzle table,
 * supporting both SQL expression columns and plain column indexes.
 */
export function createIndexSql(table: PgTable, indexName: string): string {
  const config = getPgTableConfig(table);
  const indexConfig = config.indexes.find(
    (candidate) => candidate.config.name === indexName,
  )?.config;
  if (!indexConfig) {
    throw new TypeError(`index "${indexName}" is not defined on "${config.name}"`);
  }

  const columns = indexConfig.columns.map((column) => {
    if (is(column, SQL)) return `(${renderIndexExpression(column)})`;

    const name = column && "name" in column ? column.name : undefined;
    if (typeof name !== "string" || name.length === 0) {
      throw new TypeError(`index "${indexName}" contains a column without a name`);
    }

    return pgDialect.escapeName(name);
  });

  const method = indexConfig.method ?? "btree";
  const prefix = indexConfig.unique ? "create unique index" : "create index";

  return `${prefix} ${pgDialect.escapeName(indexName)} on ${pgDialect.escapeName(config.name)} using ${method} (${columns.join(", ")})`;
}

function tableConfig(table: DrizzleTable): Readonly<{
  dialect: Dialect;
  name: string;
  columns: readonly Column[];
  sqlite: boolean;
}> {
  if (is(table, PgTable)) {
    const { name, columns } = getPgTableConfig(table);
    return { dialect: pgDialect, name, columns, sqlite: false };
  }

  const { name, columns } = getSqliteTableConfig(table);
  return { dialect: sqliteDialect, name, columns, sqlite: true };
}

function columnDefinition(column: Column, dialect: Dialect, sqlite: boolean): string {
  const parts = [dialect.escapeName(column.name), column.getSQLType()];

  if (column.generated) {
    const rendered = dialect.sqlToQuery(generatedExpression(column.generated.as));
    if (rendered.params.length > 0) {
      throw new TypeError(`generated column "${column.name}" must not contain parameters`);
    }

    parts.push(`generated always as (${rendered.sql}) ${column.generated.mode ?? "stored"}`);
  }

  if (column.hasDefault && column.default !== undefined) {
    parts.push(`default ${defaultExpression(column.default, dialect)}`);
  }

  if (column.notNull) parts.push("not null");

  if (column.primary) {
    const autoIncrement = sqlite && "autoIncrement" in column && column.autoIncrement === true;
    parts.push(autoIncrement ? "primary key autoincrement" : "primary key");
  }

  return parts.join(" ");
}

function defaultExpression(value: unknown, dialect: Dialect): string {
  if (is(value, SQL)) {
    const rendered = dialect.sqlToQuery(value);
    if (rendered.params.length > 0) {
      throw new TypeError("column default must not contain parameters");
    }

    return rendered.sql;
  }

  if (typeof value === "string") return dialect.escapeString(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);

  throw new TypeError(`unsupported default value ${String(value)}`);
}

function generatedExpression(value: unknown): SQL {
  const resolved = typeof value === "function" ? value() : value;
  if (!is(resolved, SQL)) {
    throw new TypeError("generated column expression must be a SQL expression");
  }

  return resolved;
}
