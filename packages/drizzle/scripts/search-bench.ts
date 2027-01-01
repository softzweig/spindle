/**
 * Search benchmark for the pg-core Postgres repository.
 *
 * Creates a PGlite database with realistic fixtures and times prefix, contains and fuzzy
 * searches at the requested row counts. Extend it by adding a scenario to a dataset or a
 * whole dataset to `datasets`; setup, timing and reporting are shared.
 *
 * Run it through the package script, which builds the package first so the imports below
 * resolve to `dist`:
 *
 * ```sh
 * pnpm --filter @softzweig/spindle-drizzle bench:search
 * pnpm --filter @softzweig/spindle-drizzle bench:search -- --rows 10000,100000 --runs 3
 * ```
 *
 * Options:
 * - `--rows <list>`: comma-separated row counts (default `10000,100000`).
 * - `--runs <n>`: timed runs per scenario (default `3`; one run for a million rows or more).
 * - `--tables <list>`: `posts`, `places`, `both` or `all` (default `both`).
 * - `--data-dir <dir>`: persist one PGlite data directory per dataset and row count under
 *   this directory instead of holding the database in memory. Each subdirectory is cleared
 *   before seeding.
 * - `--filter <text>`: only run scenarios whose id contains this text.
 * - `--json`: print one JSON object per setup and measurement instead of tables.
 */

import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import {
  buildSearchText,
  buildSearchVector,
  PostgresRepository,
  type SearchText,
  type SearchVector,
  type SearchWeights,
  searchTextIndex,
  searchVectorIndex,
} from "@softzweig/spindle-drizzle/pg-core";
import type { SQL } from "drizzle-orm";
import { customType, getTableConfig, type PgTable, pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { createIndexSql, createTableSql } from "../test/support/drizzle-ddl.ts";

type ScenarioMode = "prefix" | "contains" | "fuzzy";

type BenchScenario = Readonly<{
  id: string;
  mode: ScenarioMode;
  query: string;
  where?: Readonly<Record<string, string>>;
}>;

type BenchDataset = Readonly<{
  id: string;
  table: PgTable;
  seedSql: (rows: number) => string;
  vector: SearchVector;
  text: SearchText;
  weights: SearchWeights;
  scenarios: readonly BenchScenario[];
}>;

type TimedRun = Readonly<{
  runs: number;
  medianMs: number;
  minMs: number;
  maxMs: number;
}>;

const LIMIT = 25;

const tsvector = customType<{ data: string; driverData: string }>({
  dataType: () => "tsvector",
});

const postsTable = pgTable(
  "bench_posts",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    title: text("title").notNull(),
    content: text("content").notNull(),
    searchText: text("search_text")
      .notNull()
      .generatedAlwaysAs((): SQL => buildSearchText([postsTable.title, postsTable.content])),
    searchVector: tsvector("search_vector")
      .notNull()
      .generatedAlwaysAs((): SQL => buildSearchVector([postsTable.title, postsTable.content])),
  },
  (t) => [
    searchTextIndex("bench_posts_search_text_trgm", t.searchText),
    searchVectorIndex("bench_posts_search_vector_gin", t.searchVector),
  ],
);

const placesTable = pgTable(
  "bench_places",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    name: text("name").notNull(),
    formattedAddress: text("formatted_address"),
    description: text("description"),
    searchText: text("search_text")
      .notNull()
      .generatedAlwaysAs(
        (): SQL =>
          buildSearchText([
            placesTable.name,
            placesTable.formattedAddress,
            placesTable.description,
          ]),
      ),
    searchVector: tsvector("search_vector")
      .notNull()
      .generatedAlwaysAs(
        (): SQL =>
          buildSearchVector([
            placesTable.name,
            placesTable.formattedAddress,
            placesTable.description,
          ]),
      ),
  },
  (t) => [
    searchTextIndex("bench_places_search_text_trgm", t.searchText),
    searchVectorIndex("bench_places_search_vector_gin", t.searchVector),
  ],
);

const postsSeed = (rows: number): string => `
insert into bench_posts (id, organization_id, title, content)
select
  'p_' || i,
  'org_' || (i % 12),
  (array['Logistikzentrum','Spedition','Lagerhaus','Kontor','Transport','Baustoffunion','Hafenlogistik'])[1 + (i % 7)] || ' ' ||
  (array['Hamburg','Bremen','Berlin','München','Leipzig','Köln'])[1 + (i % 6)] || ' ' ||
  (array['GmbH','AG','KG','e.K.'])[1 + (i % 4)],
  'Die ' ||
  (array['Logistikzentrum','Spedition','Lagerhaus','Kontor','Transport','Baustoffunion','Hafenlogistik'])[1 + (i % 7)] || ' ' ||
  (array['Hamburg','Bremen','Berlin','München','Leipzig','Köln'])[1 + (i % 6)] || ' ' ||
  (array['GmbH','AG','KG','e.K.'])[1 + (i % 4)] ||
  ' betreibt ein modernes Lager- und Umschlagzentrum mit einem Netzwerk aus Partnern und Flotten. ' ||
  (case when i % 10 < 6 then 'Ein Schwerpunkt liegt auf logistik, distribution und spedition. ' else 'Ein Schwerpunkt liegt auf handel, einkauf und vertrieb. ' end) ||
  (case when i % 10 in (1,2,7) then 'Am Standort Hamburg werden taeglich Sendungen umgeschlagen. ' else 'Am Standort werden taeglich Sendungen umgeschlagen. ' end) ||
  (case when i % 500 = 0 then 'Seltene Referenz Nordwindhafen. ' else '' end) ||
  'Weitere Informationen zu Leistungen und Referenzen auf Anfrage.'
from generate_series(1, ${rows}) i;
`;

const placesSeed = (rows: number): string => `
insert into bench_places (id, organization_id, name, formatted_address, description)
select
  'pl_' || i,
  'org_' || (i % 12),
  (array['Hamburg','Bremen','Berlin','München','Leipzig','Köln'])[1 + (i % 6)] || ' ' ||
  (array['Depot','Lagerhaus','Kontor','Spedition','Handel','Transport'])[1 + ((i / 6) % 6)] || ' ' ||
  (array['Nord','Süd','Ost','West','Mitte'])[1 + (i % 5)],
  'Industriestrasse ' || (i % 200) || ', ' ||
  (array['Hamburg','Bremen','Berlin','München','Leipzig','Köln'])[1 + (i % 6)],
  (case when i % 10 in (0,1,2) then 'Zentral gelegenes Depot fuer logistik und spedition mit eigener Rampe. ' else 'Gewerbeobjekt mit Buero, Lager und Hof. ' end) ||
  (case when i % 500 = 0 then 'Referenz Baustoffunion. ' else '' end) ||
  'Anbindung an Autobahn und Bahn.'
from generate_series(1, ${rows}) i;
`;

const datasets: readonly BenchDataset[] = [
  {
    id: "posts",
    table: postsTable,
    seedSql: postsSeed,
    vector: postsTable.searchVector,
    text: postsTable.searchText,
    weights: { A: [postsTable.title], C: [postsTable.content] },
    scenarios: [
      { id: "prefix-broad", mode: "prefix", query: "logistik hamburg" },
      { id: "prefix-rare", mode: "prefix", query: "nordwindhafen" },
      { id: "contains-broad", mode: "contains", query: "logistik hamburg" },
      { id: "contains-rare", mode: "contains", query: "nordwindhafen" },
      { id: "contains-infix", mode: "contains", query: "windhafen" },
      { id: "fuzzy-broad", mode: "fuzzy", query: "logistik hamburg" },
      { id: "fuzzy-rare", mode: "fuzzy", query: "nordwindhafen" },
      { id: "fuzzy-rare-typo", mode: "fuzzy", query: "nordwindhafe" },
      { id: "fuzzy-broad-typo", mode: "fuzzy", query: "logistk hamburg" },
    ],
  },
  {
    id: "places",
    table: placesTable,
    seedSql: placesSeed,
    vector: placesTable.searchVector,
    text: placesTable.searchText,
    weights: {
      A: [placesTable.name],
      B: [placesTable.formattedAddress],
      C: [placesTable.description],
    },
    scenarios: [
      { id: "prefix-hamburg", mode: "prefix", query: "hamburg" },
      { id: "prefix-hamburg-depot", mode: "prefix", query: "hamburg depot" },
      { id: "contains-hamburg", mode: "contains", query: "hamburg" },
      { id: "contains-hamburg-depot", mode: "contains", query: "hamburg depot" },
      { id: "contains-rare", mode: "contains", query: "baustoffunion" },
      { id: "contains-infix", mode: "contains", query: "stoffunion" },
      { id: "contains-number", mode: "contains", query: "42" },
      { id: "fuzzy-hamburg", mode: "fuzzy", query: "hamburg" },
      { id: "fuzzy-hamburg-depot", mode: "fuzzy", query: "hamburg depot" },
      { id: "fuzzy-rare", mode: "fuzzy", query: "baustoffunion" },
      { id: "fuzzy-rare-typo", mode: "fuzzy", query: "baustofunion" },
      {
        id: "contains-filtered",
        mode: "contains",
        query: "hamburg",
        where: { organizationId: "org_3" },
      },
      {
        id: "fuzzy-filtered",
        mode: "fuzzy",
        query: "hamburg",
        where: { organizationId: "org_3" },
      },
    ],
  },
];

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

const formatDuration = (ms: number): string =>
  ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(1)} ms`;

async function seedDatabase(dataset: BenchDataset, rows: number, dataDir: string | undefined) {
  const tableName = getTableConfig(dataset.table).name;
  const dir = dataDir ? join(dataDir, `${dataset.id}-${rows}`) : undefined;
  if (dir) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
  }

  const client = dir
    ? new PGlite(dir, { extensions: { pg_trgm } })
    : new PGlite({ extensions: { pg_trgm } });

  const started = performance.now();
  await client.exec("create extension if not exists pg_trgm");
  await client.exec(createTableSql(dataset.table));
  const created = performance.now();
  await client.exec(dataset.seedSql(rows));
  const inserted = performance.now();
  for (const index of getTableConfig(dataset.table).indexes) {
    if (!index.config.name) throw new TypeError("benchmark indexes must be named");
    await client.exec(createIndexSql(dataset.table, index.config.name));
  }
  const indexed = performance.now();
  await client.exec(`analyze ${tableName}`);
  const analyzed = performance.now();

  const sizes = await client.query<{ total: string; heap: string }>(
    `select pg_size_pretty(pg_total_relation_size('${tableName}')) as total,
            pg_size_pretty(pg_relation_size('${tableName}')) as heap`,
  );

  return {
    client,
    tableName,
    setup: {
      createMs: created - started,
      insertMs: inserted - created,
      indexMs: indexed - inserted,
      analyzeMs: analyzed - indexed,
    },
    sizes: sizes.rows[0] ?? { total: "?", heap: "?" },
  };
}

async function timeScenario(
  repository: PostgresRepository<PgTable, { id: string | number }>,
  dataset: BenchDataset,
  scenario: BenchScenario,
  runs: number,
): Promise<TimedRun> {
  const times: number[] = [];
  for (let run = 0; run < runs; run++) {
    const started = performance.now();
    if (scenario.mode === "prefix") {
      await repository.search({
        where: scenario.where,
        query: scenario.query,
        vector: dataset.vector,
        limit: LIMIT,
      });
    } else if (scenario.mode === "contains") {
      await repository.search({
        where: scenario.where,
        query: scenario.query,
        text: dataset.text,
        weights: dataset.weights,
        mode: "contains",
        limit: LIMIT,
      });
    } else {
      await repository.search({
        where: scenario.where,
        query: scenario.query,
        text: dataset.text,
        weights: dataset.weights,
        mode: "fuzzy",
        limit: LIMIT,
      });
    }
    times.push(performance.now() - started);
  }

  return {
    runs,
    medianMs: median(times),
    minMs: Math.min(...times),
    maxMs: Math.max(...times),
  };
}

async function main(): Promise<void> {
  // pnpm forwards a leading `--` to the script; drop it so options still parse.
  const args = process.argv.slice(2);
  const { values } = parseArgs({
    args: args[0] === "--" ? args.slice(1) : args,
    options: {
      rows: { type: "string", default: "10000,100000" },
      runs: { type: "string", default: "3" },
      tables: { type: "string", default: "both" },
      "data-dir": { type: "string" },
      filter: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  const rowCounts = String(values.rows)
    .split(",")
    .map((value) => Number(value.trim()));
  if (rowCounts.some((count) => !Number.isInteger(count) || count < 1)) {
    throw new TypeError("--rows must be a comma-separated list of positive integers");
  }
  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1) {
    throw new TypeError("--runs must be a positive integer");
  }

  const tableFilter = String(values.tables);
  const selected =
    tableFilter === "both" || tableFilter === "all"
      ? datasets
      : datasets.filter((dataset) => tableFilter.split(",").includes(dataset.id));
  if (!selected.length) {
    throw new TypeError(`--tables must name one of: ${datasets.map((d) => d.id).join(", ")}`);
  }

  const filter = values.filter ? String(values.filter) : undefined;
  const asJson = Boolean(values.json);
  const dataDir = values["data-dir"] ? String(values["data-dir"]) : undefined;

  for (const dataset of selected) {
    const scenarios = dataset.scenarios.filter(
      (scenario) => !filter || scenario.id.includes(filter),
    );
    for (const rows of rowCounts) {
      const { client, setup, sizes } = await seedDatabase(dataset, rows, dataDir);
      const effectiveRuns = rows >= 1_000_000 ? 1 : runs;

      if (asJson) {
        console.log(
          JSON.stringify({
            type: "setup",
            dataset: dataset.id,
            rows,
            heap: sizes.heap,
            total: sizes.total,
            insertMs: +setup.insertMs.toFixed(1),
            indexMs: +setup.indexMs.toFixed(1),
            analyzeMs: +setup.analyzeMs.toFixed(1),
          }),
        );
      } else {
        console.log(
          `\n### ${dataset.id}, ${rows.toLocaleString("en-US")} rows ` +
            `(heap ${sizes.heap}, total ${sizes.total})`,
        );
        console.log(
          `setup: insert ${formatDuration(setup.insertMs)}, ` +
            `index ${formatDuration(setup.indexMs)}, ` +
            `analyze ${formatDuration(setup.analyzeMs)}; runs per scenario: ${effectiveRuns}`,
        );
      }

      const db = drizzle(client);
      const repository = PostgresRepository.of(db, dataset.table);

      if (!asJson) {
        console.log("\n| Scenario | median | min | max |");
        console.log("| --- | ---: | ---: | ---: |");
      }

      for (const scenario of scenarios) {
        const timing = await timeScenario(repository, dataset, scenario, effectiveRuns);
        if (asJson) {
          console.log(
            JSON.stringify({
              type: "scenario",
              dataset: dataset.id,
              rows,
              scenario: scenario.id,
              runs: timing.runs,
              medianMs: +timing.medianMs.toFixed(1),
              minMs: +timing.minMs.toFixed(1),
              maxMs: +timing.maxMs.toFixed(1),
            }),
          );
        } else {
          console.log(
            `| \`${scenario.id}\` (${scenario.mode}: "${scenario.query}") | ` +
              `${formatDuration(timing.medianMs)} | ${formatDuration(timing.minMs)} | ` +
              `${formatDuration(timing.maxMs)} |`,
          );
        }
      }

      await client.close();
    }
  }
}

await main();
