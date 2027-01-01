import { PGlite } from "@electric-sql/pglite";
import { encodeCursor, SpindlePaginationError } from "@softzweig/spindle-core/repository";
import { type SQL, sql } from "drizzle-orm";
import { customType, index, integer, pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PostgresRepository } from "../../src/pg-core/repositories.js";
import { buildSearchVector } from "../../src/pg-core/search.js";
import { createIndexSql, createTableSql, renderIndexExpression } from "../support/drizzle-ddl.js";

const places = pgTable("places", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  name: text("name").notNull(),
  reference: text("reference"),
  formattedAddress: text("formatted_address"),
  description: text("description"),
});

const tsvector = customType<{ data: string; driverData: string }>({
  dataType: () => "tsvector",
});

const documents = pgTable("documents", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  search: tsvector("search"),
});

const ranked = pgTable("ranked", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  rank: integer("rank").notNull(),
  relevance: integer("relevance").notNull(),
});

const indexedPlaces = pgTable(
  "indexed_places",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    name: text("name").notNull(),
    reference: text("reference"),
    formattedAddress: text("formatted_address"),
    description: text("description"),
  },
  (t) => [
    index("indexed_places_search_gin").using(
      "gin",
      buildSearchVector([t.name, t.formattedAddress, t.description]),
    ),
    index("indexed_places_english_gin").using(
      "gin",
      buildSearchVector([t.name], { config: "english" }),
    ),
  ],
);

const generatedPlaces = pgTable(
  "generated_places",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    name: text("name").notNull(),
    formattedAddress: text("formatted_address"),
    description: text("description"),
    searchVector: tsvector("search_vector")
      .notNull()
      .generatedAlwaysAs(
        (): SQL =>
          buildSearchVector([
            generatedPlaces.name,
            generatedPlaces.formattedAddress,
            generatedPlaces.description,
          ]),
      ),
  },
  (t) => [index("generated_places_search_gin").using("gin", t.searchVector)],
);

type PlaceRow = typeof places.$inferSelect;
type IndexedPlaceRow = typeof indexedPlaces.$inferSelect;

/** Runs EXPLAIN on a captured query without requiring the planner to choose an index. */
async function explain(client: PGlite, query: string, params: readonly unknown[]): Promise<string> {
  const result = await client.query<{ "QUERY PLAN": string }>(`explain ${query}`, [...params]);

  return result.rows.map((row) => row["QUERY PLAN"]).join("\n");
}

/** Proves index eligibility by removing sequential scans from the planner's options. */
async function explainWithSequentialScanDisabled(
  client: PGlite,
  query: string,
  params: readonly unknown[],
): Promise<string> {
  await client.exec("set enable_seqscan = off");
  try {
    return await explain(client, query, params);
  } finally {
    await client.exec("reset enable_seqscan");
  }
}

describe("pg-core ranked search", () => {
  const client = new PGlite();
  const db = drizzle(client);
  const placesRepository = PostgresRepository.of(db, places);
  const documentsRepository = PostgresRepository.of(db, documents);
  const rankedRepository = PostgresRepository.of(db, ranked);

  const vector = (t: typeof places) =>
    buildSearchVector([t.name, t.formattedAddress, t.description]);

  const seedPlace = async (overrides: Partial<PlaceRow> = {}) => {
    const row: PlaceRow = {
      id: "p_1",
      organizationId: "org_1",
      name: "Hamburg Depot",
      reference: null,
      formattedAddress: null,
      description: null,
      ...overrides,
    };

    await placesRepository.insert(row);

    return row;
  };

  const ids = (rows: readonly { id: string }[]) => rows.map((row) => row.id);

  const token = (payload: unknown) =>
    Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");

  beforeAll(async () => {
    for (const table of [places, documents, ranked, indexedPlaces, generatedPlaces]) {
      await db.execute(sql.raw(createTableSql(table)));
    }
    await db.execute(sql.raw(createIndexSql(generatedPlaces, "generated_places_search_gin")));
  });

  beforeEach(async () => {
    await db.delete(places);
    await db.delete(documents);
    await db.delete(ranked);
    await db.delete(indexedPlaces);
    await db.delete(generatedPlaces);
  });

  afterAll(async () => {
    await client.close();
  });

  it("ranks higher implicit weights above lower ones", async () => {
    await seedPlace({ id: "p_name", name: "Hamburg Depot" });
    await seedPlace({
      id: "p_address",
      name: "Other",
      formattedAddress: "Hamburg Depot",
    });
    await seedPlace({ id: "p_description", name: "Else", description: "Hamburg Depot" });

    const page = await placesRepository.search({
      query: "hamburg",
      vector,
      limit: 10,
    });

    expect(ids(page.items)).toEqual(["p_name", "p_address", "p_description"]);
  });

  it("ranks fields by explicit weights", async () => {
    const explicit = (t: typeof places) => buildSearchVector({ A: [t.reference], B: [t.name] });

    await seedPlace({ id: "p_name", name: "target", reference: "other" });
    await seedPlace({ id: "p_reference", name: "other", reference: "target" });

    const page = await placesRepository.search({
      query: "target",
      vector: explicit,
      limit: 10,
    });

    expect(ids(page.items)).toEqual(["p_reference", "p_name"]);
  });

  it("matches every token across concatenated fields", async () => {
    const concatenated = (t: typeof places) => buildSearchVector({ A: [t.name, t.reference] });
    const both = await seedPlace({ id: "p_both", name: "Hamburg", reference: "Depot" });
    await seedPlace({ id: "p_partial", name: "Hamburg", reference: "Port" });

    const page = await placesRepository.search({
      query: "hamburg depot",
      vector: concatenated,
      limit: 10,
    });

    expect(page.items).toEqual([both]);
  });

  it("matches prefixes, multiple tokens, normalized case and Unicode letters", async () => {
    const munich = await seedPlace({
      id: "p_munich",
      name: "München Hauptbahnhof",
      formattedAddress: "Bäckerei Straße",
    });
    await seedPlace({ id: "p_other", name: "Berlin Ostbahnhof" });

    const prefix = await placesRepository.search({
      query: "münch",
      vector,
      limit: 10,
    });
    expect(prefix.items).toEqual([munich]);

    const multi = await placesRepository.search({
      query: "MÜNCHEN HAUPT",
      vector,
      limit: 10,
    });
    expect(multi.items).toEqual([munich]);

    const address = await placesRepository.search({
      query: "bäck",
      vector,
      limit: 10,
    });
    expect(address.items).toEqual([munich]);

    const partial = await placesRepository.search({
      query: "hamburg depot",
      vector,
      limit: 10,
    });
    expect(partial.items).toEqual([]);
  });

  it("returns an empty page for empty and punctuation-only queries", async () => {
    await seedPlace();

    for (const query of ["", "   ", "!!! --- ;;;", "& | ! ( ) :*"]) {
      await expect(placesRepository.search({ query, vector, limit: 5 })).resolves.toEqual({
        items: [],
        nextCursor: null,
      });
    }
  });

  it("treats search operators as text and keeps SQL injection as a bound value", async () => {
    const both = await seedPlace({ id: "p_both", name: "Hamburg Depot" });
    const hamburg = await seedPlace({ id: "p_hamburg", name: "Hamburg Port" });
    const berlin = await seedPlace({ id: "p_berlin", name: "Berlin" });

    const orQuery = await placesRepository.search({
      query: "hamburg | port",
      vector,
      limit: 10,
    });
    expect(orQuery.items).toEqual([hamburg]);

    const negated = await placesRepository.search({
      query: "!berlin",
      vector,
      limit: 10,
    });
    expect(negated.items).toEqual([berlin]);

    const prefixed = await placesRepository.search({
      query: "hamburg:* & depot:*",
      vector,
      limit: 10,
    });
    expect(prefixed.items).toEqual([both]);

    const injected = await placesRepository.search({
      query: "hamburg'; drop table places; --",
      vector,
      limit: 10,
    });
    expect(injected.items).toEqual([]);
    await expect(placesRepository.count({})).resolves.toBe(3);
  });

  it("combines search matching with existing repository filters", async () => {
    const wanted = await seedPlace({ id: "p_a", organizationId: "org_1" });
    await seedPlace({ id: "p_b", organizationId: "org_2" });

    const page = await placesRepository.search({
      where: { organizationId: "org_1" },
      query: "hamburg",
      vector,
      limit: 10,
    });

    expect(page.items).toEqual([wanted]);
  });

  it("uses the repository's current executor inside a transaction", async () => {
    await expect(
      placesRepository.transaction(async (context) => {
        const scoped = placesRepository.withContext(context);
        await scoped.insert({
          id: "p_tx",
          organizationId: "org_1",
          name: "Hamburg Transaction",
          reference: null,
          formattedAddress: null,
          description: null,
        });

        const page = await scoped.search({
          query: "hamburg",
          vector,
          limit: 10,
        });
        expect(ids(page.items)).toEqual(["p_tx"]);

        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");

    const after = await placesRepository.search({
      query: "hamburg",
      vector,
      limit: 10,
    });
    expect(after.items).toEqual([]);
  });

  it("paginates tied relevance values deterministically by id ascending", async () => {
    await seedPlace({ id: "p_c" });
    await seedPlace({ id: "p_a" });
    await seedPlace({ id: "p_b" });

    const first = await placesRepository.search({
      query: "hamburg depot",
      vector,
      limit: 2,
    });
    expect(ids(first.items)).toEqual(["p_a", "p_b"]);
    expect(first.nextCursor).toBeTypeOf("string");

    const second = await placesRepository.search({
      query: "hamburg depot",
      vector,
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    expect(ids(second.items)).toEqual(["p_c"]);
    expect(second.nextCursor).toBeNull();
  });

  it("walks multiple pages without duplicates or gaps", async () => {
    await seedPlace({ id: "p_1", name: "Hamburg Depot Hamburg Hamburg" });
    await seedPlace({ id: "p_2", name: "Hamburg Depot" });
    await seedPlace({ id: "p_3", name: "Hamburg", formattedAddress: "Depot" });
    await seedPlace({ id: "p_4", name: "Other", description: "Hamburg Depot" });
    await seedPlace({ id: "p_5", name: "Hamburg Depot", reference: "Depot" });

    const all = await placesRepository.search({
      query: "hamburg depot",
      vector,
      limit: 100,
    });
    const walked: string[] = [];
    let cursor: string | undefined;

    for (let index = 0; index < 10; index++) {
      const page = await placesRepository.search({
        query: "hamburg depot",
        vector,
        limit: 2,
        cursor,
      });
      walked.push(...ids(page.items));

      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }

    expect(walked).toEqual(ids(all.items));
    expect(new Set(walked)).toEqual(new Set(["p_1", "p_2", "p_3", "p_4", "p_5"]));
  });

  it("rejects invalid limits, malformed cursors, incompatible orders and bad relevance", async () => {
    await seedPlace({ id: "p_a" });
    await seedPlace({ id: "p_b" });

    await expect(placesRepository.search({ query: "hamburg", vector, limit: 0 })).rejects.toThrow(
      RangeError,
    );
    await expect(
      placesRepository.search({
        query: "hamburg",
        vector,
        limit: 5,
        cursor: "not-a-token",
      }),
    ).rejects.toThrow(SpindlePaginationError);

    const idCursor = encodeCursor([{ key: "id", direction: "asc" }], ["p_a"]);
    await expect(
      placesRepository.search({
        query: "hamburg",
        vector,
        limit: 5,
        cursor: idCursor,
      }),
    ).rejects.toThrow(SpindlePaginationError);

    const regular = await placesRepository.paginate({ limit: 1 });
    await expect(
      placesRepository.search({
        query: "hamburg",
        vector,
        limit: 1,
        cursor: regular.nextCursor ?? undefined,
      }),
    ).rejects.toThrow(SpindlePaginationError);

    const search = await placesRepository.search({
      query: "hamburg",
      vector,
      limit: 1,
    });
    await expect(
      placesRepository.paginate({
        limit: 1,
        cursor: search.nextCursor ?? undefined,
      }),
    ).rejects.toThrow(SpindlePaginationError);

    for (const relevance of [null, "0.5", true, { $date: 1 }]) {
      const cursor = token({
        o: [
          ["$search.relevance", "desc"],
          ["id", "asc"],
        ],
        v: [relevance, "p_a"],
      });

      await expect(
        placesRepository.search({
          query: "hamburg",
          vector,
          limit: 5,
          cursor,
        }),
      ).rejects.toThrow(SpindlePaginationError);
    }
  });

  it("preserves entity fields named rank and relevance", async () => {
    await rankedRepository.insert({
      id: "r_1",
      name: "Hamburg Depot",
      rank: 7,
      relevance: 3,
    });
    await rankedRepository.insert({
      id: "r_2",
      name: "Hamburg Depot",
      rank: 2,
      relevance: 9,
    });

    const page = await rankedRepository.search({
      query: "hamburg",
      vector: (t) => buildSearchVector([t.name]),
      limit: 10,
    });

    expect(page.items).toEqual([
      { id: "r_1", name: "Hamburg Depot", rank: 7, relevance: 3 },
      { id: "r_2", name: "Hamburg Depot", rank: 2, relevance: 9 },
    ]);
  });

  it("supports custom SQL search vectors", async () => {
    const combined = await seedPlace({ id: "p_1", name: "Hamburg", reference: "Depot" });
    await seedPlace({ id: "p_2", name: "Hamburg", reference: "Port" });
    const custom = (t: typeof places) =>
      sql`to_tsvector('simple', coalesce(${t.name}, '') || ' ' || coalesce(${t.reference}, ''))`;

    const page = await placesRepository.search({
      query: "hamburg depot",
      vector: custom,
      limit: 10,
    });

    expect(page.items).toEqual([combined]);
  });

  it("supports an existing tsvector column", async () => {
    await db.execute(sql`
      insert into ${documents} ("id", "title", "search") values
        (${"d_1"}, ${"Hamburg"}, to_tsvector('simple', ${"Hamburg Depot"})),
        (${"d_2"}, ${"Berlin"}, to_tsvector('simple', ${"Berlin Port"}))
    `);

    const page = await documentsRepository.search({
      query: "hamburg",
      vector: (t) => t.search,
      limit: 10,
    });

    expect(ids(page.items)).toEqual(["d_1"]);
    expect(page.items[0]?.search).toContain("hamburg");
  });

  it("supports a generatedAlwaysAs search vector column", async () => {
    const captured: Array<{ query: string; params: unknown[] }> = [];
    const generatedDb = drizzle(client, {
      logger: {
        logQuery(query, params) {
          captured.push({ query, params });
        },
      },
    });
    const generatedRepository = PostgresRepository.of(generatedDb, generatedPlaces);
    const named = await generatedRepository.insert({
      id: "gp_name",
      organizationId: "org_1",
      name: "Hamburg Depot",
      formattedAddress: null,
      description: null,
    });
    expect(named.searchVector).toContain("'hamburg':1A");

    await generatedRepository.insert({
      id: "gp_address",
      organizationId: "org_1",
      name: "Other",
      formattedAddress: "Hamburg Depot",
      description: null,
    });
    captured.length = 0;

    const page = await generatedRepository.search({
      query: "hamburg",
      vector: (t) => t.searchVector,
      limit: 10,
    });
    expect(ids(page.items)).toEqual(["gp_name", "gp_address"]);

    const searchQuery = captured.find(({ query }) => query.includes("to_tsquery"));
    expect(searchQuery).toBeDefined();
    if (!searchQuery) throw new Error("expected a captured generated search query");
    expect(searchQuery.query).toContain(`"generated_places"."search_vector"`);
    expect(
      await explainWithSequentialScanDisabled(client, searchQuery.query, searchQuery.params),
    ).toContain("generated_places_search_gin");

    const patched = await generatedRepository.patch("gp_name", { name: "Berlin Port" });
    expect(patched.searchVector).toContain("'berlin':1A");

    const after = await generatedRepository.search({
      query: "hamburg",
      vector: (t) => t.searchVector,
      limit: 10,
    });
    expect(ids(after.items)).toEqual(["gp_address"]);
  });

  it("uses simple by default and supports a custom text search configuration", async () => {
    await seedPlace({ id: "p_run", name: "run" });
    const simpleVector = (t: typeof places) => buildSearchVector([t.name]);

    const simple = await placesRepository.search({
      query: "running",
      vector: simpleVector,
      limit: 10,
    });
    expect(simple.items).toEqual([]);

    const english = await placesRepository.search({
      query: "running",
      config: "english",
      vector: (t, config) => buildSearchVector([t.name], { config }),
      limit: 10,
    });
    expect(ids(english.items)).toEqual(["p_run"]);
  });

  it("matches Drizzle-defined GIN expression indexes and proves eligibility with EXPLAIN", async () => {
    const captured: Array<{ query: string; params: unknown[] }> = [];
    const loggedDb = drizzle(client, {
      logger: {
        logQuery(query, params) {
          captured.push({ query, params });
        },
      },
    });
    const repository = PostgresRepository.of(loggedDb, indexedPlaces);

    try {
      await db.execute(sql.raw(createIndexSql(indexedPlaces, "indexed_places_search_gin")));
      await db.execute(sql.raw(createIndexSql(indexedPlaces, "indexed_places_english_gin")));

      const hamburg: IndexedPlaceRow = {
        id: "p_hamburg",
        organizationId: "org_1",
        name: "Hamburg Depot",
        reference: null,
        formattedAddress: "Hafenstraße 1",
        description: null,
      };
      await repository.insert(hamburg);
      await repository.insert({
        id: "p_berlin",
        organizationId: "org_1",
        name: "Berlin Port",
        reference: null,
        formattedAddress: null,
        description: null,
      });
      await repository.insert({
        id: "p_run",
        organizationId: "org_1",
        name: "run",
        reference: null,
        formattedAddress: null,
        description: null,
      });
      captured.length = 0;

      const simpleVector = (t: typeof indexedPlaces) =>
        buildSearchVector([t.name, t.formattedAddress, t.description]);
      const page = await repository.search({
        query: "hamburg depot",
        vector: simpleVector,
        limit: 10,
      });
      expect(page.items).toEqual([hamburg]);

      const searchQuery = captured.find(({ query }) => query.includes("to_tsquery"));
      expect(searchQuery).toBeDefined();
      if (!searchQuery) throw new Error("expected a captured search query");

      const simpleExpression = renderIndexExpression(simpleVector(indexedPlaces));
      expect(simpleExpression).not.toContain("::regconfig");
      expect(searchQuery.query).toContain(simpleExpression);
      expect(searchQuery.query).not.toContain("::regconfig");
      expect(searchQuery.params).not.toContain("simple");

      // The planner may legitimately prefer a sequential scan for such a small table; the
      // forced plan only checks that the expression index is eligible for this predicate.
      expect(await explain(client, searchQuery.query, searchQuery.params)).toBeTypeOf("string");
      expect(
        await explainWithSequentialScanDisabled(client, searchQuery.query, searchQuery.params),
      ).toContain("indexed_places_search_gin");

      captured.length = 0;
      const englishPage = await repository.search({
        query: "running",
        config: "english",
        vector: (t, config) => buildSearchVector([t.name], { config }),
        limit: 10,
      });
      expect(ids(englishPage.items)).toEqual(["p_run"]);

      const englishQuery = captured.find(({ query }) => query.includes("to_tsquery"));
      expect(englishQuery).toBeDefined();
      if (!englishQuery) throw new Error("expected a captured english search query");

      const englishExpression = renderIndexExpression(
        buildSearchVector([indexedPlaces.name], { config: "english" }),
      );
      expect(englishQuery.query).toContain(englishExpression);
      expect(englishQuery.query).not.toContain("::regconfig");
      expect(
        await explainWithSequentialScanDisabled(client, englishQuery.query, englishQuery.params),
      ).toContain("indexed_places_english_gin");
    } finally {
      await client.exec("reset enable_seqscan");
      await db.execute(sql.raw('drop index if exists "indexed_places_search_gin"'));
      await db.execute(sql.raw('drop index if exists "indexed_places_english_gin"'));
    }
  });
});
