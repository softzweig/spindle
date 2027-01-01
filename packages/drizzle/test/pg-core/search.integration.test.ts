import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import {
  encodeCursor,
  type OrderBy,
  SpindlePaginationError,
} from "@softzweig/spindle-core/repository";
import { type SQL, sql } from "drizzle-orm";
import { customType, integer, pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  buildSearchSubject,
  buildSearchText,
  buildSearchVector,
  PostgresRepository,
  type SearchSubjectTarget,
  type SearchWeights,
  searchTextIndex,
  searchVectorIndex,
} from "../../src/pg-core/index.js";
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
    searchVectorIndex(
      "indexed_places_search_gin",
      buildSearchSubject([t.name, t.formattedAddress, t.description]),
    ),
    searchVectorIndex(
      "indexed_places_english_gin",
      buildSearchSubject([t.name], { config: "english" }),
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
  (t) => [searchVectorIndex("generated_places_search_gin", sql`(${t.searchVector})`)],
);

const trigramPlaces = pgTable(
  "trigram_places",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    name: text("name").notNull(),
    reference: text("reference"),
    formattedAddress: text("formatted_address"),
    description: text("description"),
  },
  (t) => [
    searchTextIndex(
      "trigram_places_search_trgm",
      buildSearchSubject([t.name, t.formattedAddress, t.description]),
    ),
  ],
);

const generatedTextPlaces = pgTable(
  "generated_text_places",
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
            generatedTextPlaces.name,
            generatedTextPlaces.formattedAddress,
            generatedTextPlaces.description,
          ]),
      ),
  },
  (t) => [searchTextIndex("generated_text_places_search_trgm", t.searchText)],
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
  const client = new PGlite({ extensions: { pg_trgm } });
  const db = drizzle(client);
  const placesRepository = PostgresRepository.of(db, places);
  const documentsRepository = PostgresRepository.of(db, documents);
  const rankedRepository = PostgresRepository.of(db, ranked);

  const subject = (t: typeof places) =>
    buildSearchSubject([t.name, t.formattedAddress, t.description]);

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
    await client.exec("create extension if not exists pg_trgm");
    for (const table of [
      places,
      documents,
      ranked,
      indexedPlaces,
      generatedPlaces,
      trigramPlaces,
      generatedTextPlaces,
    ]) {
      await db.execute(sql.raw(createTableSql(table)));
    }
    await db.execute(sql.raw(createIndexSql(generatedPlaces, "generated_places_search_gin")));
    await db.execute(sql.raw(createIndexSql(trigramPlaces, "trigram_places_search_trgm")));
    await db.execute(
      sql.raw(createIndexSql(generatedTextPlaces, "generated_text_places_search_trgm")),
    );
  });

  beforeEach(async () => {
    await db.delete(places);
    await db.delete(documents);
    await db.delete(ranked);
    await db.delete(indexedPlaces);
    await db.delete(generatedPlaces);
    await db.delete(trigramPlaces);
    await db.delete(generatedTextPlaces);
  });

  afterAll(async () => {
    await client.close();
  });

  describe("prefix mode", () => {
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
        subject,
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_name", "p_address", "p_description"]);
    });

    it("ranks fields by explicit weights", async () => {
      const explicit = (t: typeof places) => buildSearchSubject({ A: [t.reference], B: [t.name] });

      await seedPlace({ id: "p_name", name: "target", reference: "other" });
      await seedPlace({ id: "p_reference", name: "other", reference: "target" });

      const page = await placesRepository.search({
        query: "target",
        subject: explicit,
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_reference", "p_name"]);
    });

    it("matches every token across concatenated fields", async () => {
      const concatenated = (t: typeof places) => buildSearchSubject({ A: [t.name, t.reference] });
      const both = await seedPlace({ id: "p_both", name: "Hamburg", reference: "Depot" });
      await seedPlace({ id: "p_partial", name: "Hamburg", reference: "Port" });

      const page = await placesRepository.search({
        query: "hamburg depot",
        subject: concatenated,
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
        subject,
        limit: 10,
      });
      expect(prefix.items).toEqual([munich]);

      const multi = await placesRepository.search({
        query: "MÜNCHEN HAUPT",
        subject,
        limit: 10,
      });
      expect(multi.items).toEqual([munich]);

      const address = await placesRepository.search({
        query: "bäck",
        subject,
        limit: 10,
      });
      expect(address.items).toEqual([munich]);

      const partial = await placesRepository.search({
        query: "hamburg depot",
        subject,
        limit: 10,
      });
      expect(partial.items).toEqual([]);
    });

    it("returns an empty page for empty and punctuation-only queries", async () => {
      await seedPlace();

      for (const query of ["", "   ", "!!! --- ;;;", "& | ! ( ) :*"]) {
        await expect(placesRepository.search({ query, subject, limit: 5 })).resolves.toEqual({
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
        subject,
        limit: 10,
      });
      expect(orQuery.items).toEqual([hamburg]);

      const negated = await placesRepository.search({
        query: "!berlin",
        subject,
        limit: 10,
      });
      expect(negated.items).toEqual([berlin]);

      const prefixed = await placesRepository.search({
        query: "hamburg:* & depot:*",
        subject,
        limit: 10,
      });
      expect(prefixed.items).toEqual([both]);

      const injected = await placesRepository.search({
        query: "hamburg'; drop table places; --",
        subject,
        limit: 10,
      });
      expect(injected.items).toEqual([]);
      await expect(placesRepository.count({})).resolves.toBe(3);
    });

    it("combines matching with existing repository filters", async () => {
      const wanted = await seedPlace({ id: "p_a", organizationId: "org_1" });
      await seedPlace({ id: "p_b", organizationId: "org_2" });

      const page = await placesRepository.search({
        where: { organizationId: "org_1" },
        query: "hamburg",
        subject,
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
            subject,
            limit: 10,
          });
          expect(ids(page.items)).toEqual(["p_tx"]);

          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");

      const after = await placesRepository.search({
        query: "hamburg",
        subject,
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
        subject,
        limit: 2,
      });
      expect(ids(first.items)).toEqual(["p_a", "p_b"]);
      expect(first.nextCursor).toBeTypeOf("string");

      const second = await placesRepository.search({
        query: "hamburg depot",
        subject,
        limit: 2,
        cursor: first.nextCursor ?? undefined,
      });
      expect(ids(second.items)).toEqual(["p_c"]);
      expect(second.nextCursor).toBeNull();
    });

    it("keeps relevance first and breaks ties by the requested orderBy", async () => {
      const high = await seedPlace({ id: "p_high", name: "A Hamburg" });
      const zeta = await seedPlace({ id: "p_z", name: "Zeta", description: "Hamburg" });
      const beta = await seedPlace({ id: "p_b", name: "Beta", description: "Hamburg" });

      const byName = await placesRepository.search({
        query: "hamburg",
        subject,
        orderBy: { name: "desc" },
        limit: 10,
      });
      expect(byName.items).toEqual([high, zeta, beta]);

      const byId = await placesRepository.search({
        query: "hamburg",
        subject,
        limit: 10,
      });
      expect(byId.items).toEqual([high, beta, zeta]);
    });

    it("walks pages ordered by relevance and the requested orderBy", async () => {
      await seedPlace({ id: "p_high", name: "A Hamburg" });
      await seedPlace({ id: "p_z", name: "Zeta", description: "Hamburg" });
      await seedPlace({ id: "p_b", name: "Beta", description: "Hamburg" });

      const first = await placesRepository.search({
        query: "hamburg",
        subject,
        orderBy: { name: "desc" },
        limit: 2,
      });
      expect(ids(first.items)).toEqual(["p_high", "p_z"]);
      expect(first.nextCursor).toBeTypeOf("string");

      const second = await placesRepository.search({
        query: "hamburg",
        subject,
        orderBy: { name: "desc" },
        limit: 2,
        cursor: first.nextCursor ?? undefined,
      });
      expect(ids(second.items)).toEqual(["p_b"]);
      expect(second.nextCursor).toBeNull();
    });

    it("uses the repository's default order to break relevance ties", async () => {
      const byName = PostgresRepository.of(db, places, { orderBy: { name: "desc" } });
      const high = await seedPlace({ id: "p_high", name: "A Hamburg" });
      const zeta = await seedPlace({ id: "p_z", name: "Zeta", description: "Hamburg" });
      const beta = await seedPlace({ id: "p_b", name: "Beta", description: "Hamburg" });

      const page = await byName.search({ query: "hamburg", subject, limit: 10 });

      expect(page.items).toEqual([high, zeta, beta]);
    });

    it("walks multiple pages without duplicates or gaps", async () => {
      await seedPlace({ id: "p_1", name: "Hamburg Depot Hamburg Hamburg" });
      await seedPlace({ id: "p_2", name: "Hamburg Depot" });
      await seedPlace({ id: "p_3", name: "Hamburg", formattedAddress: "Depot" });
      await seedPlace({ id: "p_4", name: "Other", description: "Hamburg Depot" });
      await seedPlace({ id: "p_5", name: "Hamburg Depot", reference: "Depot" });

      const all = await placesRepository.search({
        query: "hamburg depot",
        subject,
        limit: 100,
      });
      const walked: string[] = [];
      let cursor: string | undefined;

      for (let index = 0; index < 10; index++) {
        const page = await placesRepository.search({
          query: "hamburg depot",
          subject,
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

      await expect(
        placesRepository.search({ query: "hamburg", subject, limit: 0 }),
      ).rejects.toThrow(RangeError);
      await expect(
        placesRepository.search({
          query: "hamburg",
          subject,
          limit: 5,
          cursor: "not-a-token",
        }),
      ).rejects.toThrow(SpindlePaginationError);

      const idCursor = encodeCursor([{ key: "id", direction: "asc" }], ["p_a"]);
      await expect(
        placesRepository.search({
          query: "hamburg",
          subject,
          limit: 5,
          cursor: idCursor,
        }),
      ).rejects.toThrow(SpindlePaginationError);

      const regular = await placesRepository.paginate({ limit: 1 });
      await expect(
        placesRepository.search({
          query: "hamburg",
          subject,
          limit: 1,
          cursor: regular.nextCursor ?? undefined,
        }),
      ).rejects.toThrow(SpindlePaginationError);

      const search = await placesRepository.search({
        query: "hamburg",
        subject,
        limit: 1,
      });
      await expect(
        placesRepository.paginate({
          limit: 1,
          cursor: search.nextCursor ?? undefined,
        }),
      ).rejects.toThrow(SpindlePaginationError);
      await expect(
        placesRepository.search({
          query: "hamburg",
          subject: (t) => t.name,
          mode: "contains",
          limit: 1,
          cursor: search.nextCursor ?? undefined,
        }),
      ).rejects.toThrow(SpindlePaginationError);

      const ordered = await placesRepository.search({
        query: "hamburg",
        subject,
        orderBy: { name: "desc" },
        limit: 1,
      });
      await expect(
        placesRepository.search({
          query: "hamburg",
          subject,
          limit: 1,
          cursor: ordered.nextCursor ?? undefined,
        }),
      ).rejects.toThrow(SpindlePaginationError);

      await expect(
        placesRepository.search({
          query: "hamburg",
          subject,
          orderBy: { "$search.relevance.prefix": "asc" } as unknown as OrderBy<PlaceRow>,
          limit: 5,
        }),
      ).rejects.toThrow(SpindlePaginationError);

      for (const relevance of [null, "0.5", true, { $date: 1 }]) {
        const cursor = token({
          o: [
            ["$search.relevance.prefix", "desc"],
            ["id", "asc"],
          ],
          v: [relevance, "p_a"],
        });

        await expect(
          placesRepository.search({
            query: "hamburg",
            subject,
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
        subject: (t) => buildSearchSubject([t.name]),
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
        subject: custom,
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
        subject: (t) => t.search,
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
        subject: (t) => t.searchVector,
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
        subject: (t) => t.searchVector,
        limit: 10,
      });
      expect(ids(after.items)).toEqual(["gp_address"]);
    });

    it("uses simple by default and supports a custom text search configuration", async () => {
      await seedPlace({ id: "p_run", name: "run" });
      const simpleSubject = (t: typeof places) => buildSearchSubject([t.name]);

      const simple = await placesRepository.search({
        query: "running",
        subject: simpleSubject,
        limit: 10,
      });
      expect(simple.items).toEqual([]);

      const english = await placesRepository.search({
        query: "running",
        config: "english",
        subject: (t, config) => buildSearchSubject([t.name], { config }),
        limit: 10,
      });
      expect(ids(english.items)).toEqual(["p_run"]);

      const built = await placesRepository.search({
        query: "running",
        subject: buildSearchSubject([places.name], { config: "english" }),
        limit: 10,
      });
      expect(ids(built.items)).toEqual(["p_run"]);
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

        const simpleSubject = (t: typeof indexedPlaces) =>
          buildSearchSubject([t.name, t.formattedAddress, t.description]);
        const page = await repository.search({
          query: "hamburg depot",
          subject: simpleSubject,
          limit: 10,
        });
        expect(page.items).toEqual([hamburg]);

        const searchQuery = captured.find(({ query }) => query.includes("to_tsquery"));
        expect(searchQuery).toBeDefined();
        if (!searchQuery) throw new Error("expected a captured search query");

        const simpleExpression = renderIndexExpression(simpleSubject(indexedPlaces).vector());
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
          subject: (t, config) => buildSearchSubject([t.name], { config }),
          limit: 10,
        });
        expect(ids(englishPage.items)).toEqual(["p_run"]);

        const englishQuery = captured.find(({ query }) => query.includes("to_tsquery"));
        expect(englishQuery).toBeDefined();
        if (!englishQuery) throw new Error("expected a captured english search query");

        const englishExpression = renderIndexExpression(
          buildSearchSubject([indexedPlaces.name], { config: "english" }).vector(),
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

  describe("contains mode", () => {
    it("matches infix substrings and short numeric tokens while prefix search stays unchanged", async () => {
      const depot = await seedPlace({ id: "p_depot", name: "Hauptdepot 42" });
      const other = await seedPlace({ id: "p_other", name: "Hauptdepot 43" });
      await seedPlace({ id: "p_berlin", name: "Berlin Port" });

      const prefix = await placesRepository.search({ query: "depot 42", subject, limit: 10 });
      expect(prefix.items).toEqual([]);

      const byQuery = await placesRepository.search({
        query: "depot 42",
        subject,
        mode: "contains",
        limit: 10,
      });
      expect(byQuery.items).toEqual([depot]);

      const byNumber = await placesRepository.search({
        query: "42",
        subject,
        mode: "contains",
        limit: 10,
      });
      expect(byNumber.items).toEqual([depot]);

      const otherNumber = await placesRepository.search({
        query: "43",
        subject,
        mode: "contains",
        limit: 10,
      });
      expect(otherNumber.items).toEqual([other]);

      const infix = await placesRepository.search({
        query: "hauptde",
        subject,
        mode: "contains",
        limit: 10,
      });
      expect(ids(infix.items)).toEqual(["p_depot", "p_other"]);
    });

    it("is exact about spelling while fuzzy mode still matches typos", async () => {
      const baustoff = await seedPlace({ id: "p_baustoff", name: "Baustoffunion Hamburg" });
      await seedPlace({ id: "p_other", name: "Hamburg Depot" });

      const literal = await placesRepository.search({
        query: "stoffunion",
        subject,
        mode: "contains",
        limit: 10,
      });
      expect(literal.items).toEqual([baustoff]);

      const typo = await placesRepository.search({
        query: "Baustofunion",
        subject,
        mode: "contains",
        limit: 10,
      });
      expect(typo.items).toEqual([]);

      const fuzzy = await placesRepository.search({
        query: "Baustofunion",
        subject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(fuzzy.items).toEqual([baustoff]);
    });

    it("ranks fields by the subject's implicit weights", async () => {
      await seedPlace({ id: "p_desc", name: "Other", description: "Hamburg" });
      await seedPlace({ id: "p_addr", name: "Other", formattedAddress: "Hamburg" });
      await seedPlace({ id: "p_name", name: "Hamburg" });

      const page = await placesRepository.search({
        query: "hamburg",
        subject,
        mode: "contains",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_name", "p_addr", "p_desc"]);
    });

    it("ranks fields by explicit subject and request weights", async () => {
      await seedPlace({ id: "p_a_name", name: "Hamburg" });
      await seedPlace({ id: "p_z_desc", name: "Other", description: "Hamburg" });

      const byDescription = await placesRepository.search({
        query: "hamburg",
        subject: (t) => buildSearchSubject({ A: [t.description], C: [t.name] }),
        mode: "contains",
        limit: 10,
      });
      expect(ids(byDescription.items)).toEqual(["p_z_desc", "p_a_name"]);

      const byRequestWeights = await placesRepository.search({
        query: "hamburg",
        subject,
        weights: (t) => ({ A: [t.description], B: [t.name] }),
        mode: "contains",
        limit: 10,
      });
      expect(ids(byRequestWeights.items)).toEqual(["p_z_desc", "p_a_name"]);
    });

    it("ranks all four implicit weights above one another", async () => {
      await seedPlace({ id: "p_a", name: "Other", description: "target" });
      await seedPlace({ id: "p_b", name: "Other", formattedAddress: "target" });
      await seedPlace({ id: "p_c", name: "Other", reference: "target" });
      await seedPlace({ id: "p_d", name: "target" });
      const fourFieldSubject = (t: typeof places) =>
        buildSearchSubject([t.name, t.reference, t.formattedAddress, t.description]);

      const page = await placesRepository.search({
        query: "target",
        subject: fourFieldSubject,
        mode: "contains",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_d", "p_c", "p_b", "p_a"]);
    });

    it("ranks fields grouped under the same weight equally", async () => {
      await seedPlace({ id: "p_name", name: "target" });
      await seedPlace({ id: "p_ref", name: "Other", reference: "target" });
      await seedPlace({ id: "p_a_desc", name: "Other", description: "target" });

      const page = await placesRepository.search({
        query: "target",
        subject: (t) => buildSearchSubject({ A: [t.name, t.reference], C: [t.description] }),
        mode: "contains",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_name", "p_ref", "p_a_desc"]);
    });

    it("ranks multi-token matches across weighted fields", async () => {
      await seedPlace({ id: "p_low", name: "Other", description: "Hamburg Depot" });
      await seedPlace({ id: "p_split", name: "Hamburg", description: "Depot" });
      await seedPlace({ id: "p_high", name: "Hamburg Depot" });

      const page = await placesRepository.search({
        query: "hamburg depot",
        subject,
        mode: "contains",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_high", "p_split", "p_low"]);
    });

    it("ranks matches in more weighted fields higher", async () => {
      await seedPlace({ id: "p_a_name", name: "Hamburg" });
      await seedPlace({ id: "p_z_both", name: "Hamburg", description: "Hamburg" });

      const page = await placesRepository.search({
        query: "hamburg",
        subject,
        mode: "contains",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_z_both", "p_a_name"]);
    });

    it("uses request weights to rank only and does not restrict which fields match", async () => {
      await seedPlace({ id: "p_a", name: "Hauptdepot 42", description: "Other" });
      await seedPlace({ id: "p_b", name: "Other", description: "Hauptdepot 42" });

      const page = await placesRepository.search({
        query: "depot 42",
        subject,
        weights: (t) => ({ D: [t.description] }),
        mode: "contains",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_b", "p_a"]);
    });

    it("matches on the text target only, even when weights name other fields", async () => {
      await seedPlace({ id: "p_ref", name: "Other", reference: "Hamburg" });

      const page = await placesRepository.search({
        query: "hamburg",
        subject,
        weights: (t) => ({ A: [t.reference] }),
        mode: "contains",
        limit: 10,
      });

      expect(page.items).toEqual([]);
    });

    it("accepts column, callback, static, SQL expression and custom weights", async () => {
      await seedPlace({ id: "p_a", name: "Hauptdepot 42" });
      await seedPlace({ id: "p_b", name: "Other", description: "Depot 42" });
      const custom = (t: typeof places) =>
        sql`lower(${t.name} || ' ' || coalesce(${t.description}, ''))`;

      const byColumn = await placesRepository.search({
        query: "depot",
        subject: places.name,
        mode: "contains",
        limit: 10,
      });
      expect(ids(byColumn.items)).toEqual(["p_a"]);

      const byCallback = await placesRepository.search({
        query: "42",
        subject: (t) => t.description,
        mode: "contains",
        limit: 10,
      });
      expect(ids(byCallback.items)).toEqual(["p_b"]);

      const plainCustom = await placesRepository.search({
        query: "depot 42",
        subject: custom,
        mode: "contains",
        limit: 10,
      });
      expect(ids(plainCustom.items)).toEqual(["p_a", "p_b"]);

      const weightedCustom = await placesRepository.search({
        query: "depot",
        subject: custom,
        weights: (t) => ({ A: [t.description], C: [t.name] }),
        mode: "contains",
        limit: 10,
      });
      expect(ids(weightedCustom.items)).toEqual(["p_b", "p_a"]);

      const staticWeights = await placesRepository.search({
        query: "depot",
        subject: custom,
        weights: { A: [places.description], B: [places.name] },
        mode: "contains",
        limit: 10,
      });
      expect(ids(staticWeights.items)).toEqual(["p_b", "p_a"]);

      const arrayWeights = await placesRepository.search({
        query: "depot",
        subject: custom,
        weights: [places.description, places.name],
        mode: "contains",
        limit: 10,
      });
      expect(ids(arrayWeights.items)).toEqual(["p_b", "p_a"]);

      const expressionWeights = await placesRepository.search({
        query: "depot",
        subject: custom,
        weights: (t) => ({ A: [sql`lower(${t.description})`] }),
        mode: "contains",
        limit: 10,
      });
      expect(ids(expressionWeights.items)).toEqual(["p_b", "p_a"]);
    });

    it("normalizes case and Unicode, splits punctuation and keeps short tokens", async () => {
      const munich = await seedPlace({
        id: "p_munich",
        name: "München Hauptbahnhof",
        formattedAddress: "Bäckerei Straße",
      });
      await seedPlace({ id: "p_other", name: "Berlin Ostbahnhof" });

      const single = await placesRepository.search({
        query: "münch",
        subject,
        mode: "contains",
        limit: 10,
      });
      expect(single.items).toEqual([munich]);

      const multi = await placesRepository.search({
        query: "MÜNCHEN HAUPT",
        subject,
        mode: "contains",
        limit: 10,
      });
      expect(multi.items).toEqual([munich]);

      const address = await placesRepository.search({
        query: "bäck",
        subject,
        mode: "contains",
        limit: 10,
      });
      expect(address.items).toEqual([munich]);

      const decomposed = await placesRepository.search({
        query: "Mu\u0308nchen",
        subject,
        mode: "contains",
        limit: 10,
      });
      expect(decomposed.items).toEqual([munich]);

      const punctuated = await placesRepository.search({
        query: "münchen-hauptbahnhof",
        subject,
        mode: "contains",
        limit: 10,
      });
      expect(punctuated.items).toEqual([munich]);

      const repeated = await placesRepository.search({
        query: "  münchen   münchen  ",
        subject,
        mode: "contains",
        limit: 10,
      });
      expect(repeated.items).toEqual([munich]);

      const shortToken = await placesRepository.search({
        query: "mü",
        subject,
        mode: "contains",
        limit: 10,
      });
      expect(shortToken.items).toEqual([munich]);
    });

    it("strips ILIKE wildcards, treats operators as text and keeps SQL injection bound", async () => {
      const hundred = await seedPlace({ id: "p_100", name: "Hamburg 100" });
      await seedPlace({ id: "p_200", name: "Hamburg 200" });
      await seedPlace({ id: "p_depot", name: "Hamburg Depot" });

      const wildcard = await placesRepository.search({
        query: "100%",
        subject: (t) => t.name,
        mode: "contains",
        limit: 10,
      });
      expect(wildcard.items).toEqual([hundred]);

      const operators = await placesRepository.search({
        query: "hamburg | depot",
        subject,
        mode: "contains",
        limit: 10,
      });
      expect(ids(operators.items)).toContain("p_depot");
      expect(operators.items).toHaveLength(1);

      const injected = await placesRepository.search({
        query: "hamburg'; drop table places; --",
        subject,
        mode: "contains",
        limit: 10,
      });
      expect(injected.items).toEqual([]);
      await expect(placesRepository.count({})).resolves.toBe(3);
    });

    it("combines matching with existing repository filters", async () => {
      const wanted = await seedPlace({
        id: "p_wanted",
        organizationId: "org_1",
        name: "Hauptdepot 42",
      });
      await seedPlace({ id: "p_other", organizationId: "org_2", name: "Hauptdepot 42" });

      const page = await placesRepository.search({
        where: { organizationId: "org_1" },
        query: "depot 42",
        subject,
        mode: "contains",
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
            name: "Hauptdepot 42",
            reference: null,
            formattedAddress: null,
            description: null,
          });

          const page = await scoped.search({
            query: "depot 42",
            subject,
            mode: "contains",
            limit: 10,
          });
          expect(ids(page.items)).toEqual(["p_tx"]);

          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");

      const after = await placesRepository.search({
        query: "depot 42",
        subject,
        mode: "contains",
        limit: 10,
      });
      expect(after.items).toEqual([]);
    });

    it("paginates tied relevance values deterministically by id ascending", async () => {
      await seedPlace({ id: "p_c" });
      await seedPlace({ id: "p_a" });
      await seedPlace({ id: "p_b" });
      const nameColumn = (t: typeof places) => t.name;

      const first = await placesRepository.search({
        query: "hamburg",
        subject: nameColumn,
        mode: "contains",
        limit: 2,
      });
      expect(ids(first.items)).toEqual(["p_a", "p_b"]);
      expect(first.nextCursor).toBeTypeOf("string");

      const second = await placesRepository.search({
        query: "hamburg",
        subject: nameColumn,
        mode: "contains",
        limit: 2,
        cursor: first.nextCursor ?? undefined,
      });
      expect(ids(second.items)).toEqual(["p_c"]);
      expect(second.nextCursor).toBeNull();
    });

    it("breaks equal relevance ties by the requested orderBy", async () => {
      await seedPlace({ id: "p_1", name: "Hamburg Z" });
      await seedPlace({ id: "p_2", name: "Hamburg A" });
      await seedPlace({ id: "p_3", name: "Hamburg M" });

      const page = await placesRepository.search({
        query: "hamburg",
        subject: (t) => t.name,
        orderBy: { name: "desc" },
        mode: "contains",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_1", "p_3", "p_2"]);
    });

    it("walks weighted contains pages without duplicates or gaps", async () => {
      await seedPlace({ id: "p_1", name: "Hamburg Depot Hamburg Hamburg" });
      await seedPlace({ id: "p_2", name: "Hamburg Depot" });
      await seedPlace({ id: "p_3", name: "Hamburg", formattedAddress: "Depot" });
      await seedPlace({ id: "p_4", name: "Other", description: "Hamburg Depot" });
      await seedPlace({ id: "p_5", name: "Hamburg Depot", reference: "Depot" });

      const all = await placesRepository.search({
        query: "hamburg depot",
        subject,
        mode: "contains",
        limit: 100,
      });
      const walked: string[] = [];
      let cursor: string | undefined;

      for (let index = 0; index < 10; index++) {
        const page = await placesRepository.search({
          query: "hamburg depot",
          subject,
          mode: "contains",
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

    it("matches a Drizzle-built trigram expression index and proves eligibility with EXPLAIN", async () => {
      const captured: Array<{ query: string; params: unknown[] }> = [];
      const loggedDb = drizzle(client, {
        logger: {
          logQuery(query, params) {
            captured.push({ query, params });
          },
        },
      });
      const repository = PostgresRepository.of(loggedDb, trigramPlaces);
      const trigramSubject = (t: typeof trigramPlaces) =>
        buildSearchSubject([t.name, t.formattedAddress, t.description]);

      await repository.insert({
        id: "p_baustoff",
        organizationId: "org_1",
        name: "Baustoffunion Hamburg",
        reference: null,
        formattedAddress: "Hauptdepot 42",
        description: null,
      });
      captured.length = 0;

      const page = await repository.search({
        query: "stoffunion 42",
        subject: trigramSubject,
        mode: "contains",
        limit: 10,
      });
      expect(ids(page.items)).toEqual(["p_baustoff"]);

      const searchQuery = captured.find(({ query }) => query.includes("ilike"));
      expect(searchQuery).toBeDefined();
      if (!searchQuery) throw new Error("expected a captured contains search query");
      expect(searchQuery.query).toContain(
        renderIndexExpression(trigramSubject(trigramPlaces).text()),
      );
      expect(searchQuery.query).not.toContain("word_similarity");
      expect(
        await explainWithSequentialScanDisabled(client, searchQuery.query, searchQuery.params),
      ).toContain("trigram_places_search_trgm");

      captured.length = 0;
      const weightedSubject = (t: typeof trigramPlaces) =>
        buildSearchSubject({ A: [t.name], B: [t.formattedAddress], C: [t.description] });
      const weightedPage = await repository.search({
        query: "stoffunion 42",
        subject: weightedSubject,
        mode: "contains",
        limit: 10,
      });
      expect(ids(weightedPage.items)).toEqual(["p_baustoff"]);

      const weightedQuery = captured.find(({ query }) => query.includes("ilike"));
      expect(weightedQuery).toBeDefined();
      if (!weightedQuery) throw new Error("expected a captured weighted contains search query");
      expect(weightedQuery.query).toContain("* 0.4");
      expect(
        await explainWithSequentialScanDisabled(client, weightedQuery.query, weightedQuery.params),
      ).toContain("trigram_places_search_trgm");
    });

    it("indexes a generated search text column and ranks it with explicit weights", async () => {
      const captured: Array<{ query: string; params: unknown[] }> = [];
      const loggedDb = drizzle(client, {
        logger: {
          logQuery(query, params) {
            captured.push({ query, params });
          },
        },
      });
      const repository = PostgresRepository.of(loggedDb, generatedTextPlaces);

      const named = await repository.insert({
        id: "p_a_name",
        organizationId: "org_1",
        name: "Baustoffunion",
        formattedAddress: "Hauptdepot 42",
        description: null,
      });
      expect(named.searchText).toBe("Baustoffunion Hauptdepot 42 ");
      await repository.insert({
        id: "p_z_desc",
        organizationId: "org_1",
        name: "Other",
        formattedAddress: null,
        description: "Baustoffunion",
      });
      captured.length = 0;

      const page = await repository.search({
        query: "baustoffunion",
        subject: (t) => t.searchText,
        weights: (t) => ({ A: [t.description], C: [t.name] }),
        mode: "contains",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_z_desc", "p_a_name"]);

      const searchQuery = captured.find(({ query }) => query.includes("ilike"));
      expect(searchQuery).toBeDefined();
      if (!searchQuery) throw new Error("expected a captured generated text contains query");
      expect(searchQuery.query).toContain(`"generated_text_places"."search_text"`);
      expect(searchQuery.query).toContain("* 0.2");
      expect(
        await explainWithSequentialScanDisabled(client, searchQuery.query, searchQuery.params),
      ).toContain("generated_text_places_search_trgm");
    });

    it("rejects invalid limits, cursors, contains subjects and weights", async () => {
      await seedPlace({ id: "p_a" });
      const name = (t: typeof places) => t.name;

      await expect(
        placesRepository.search({ query: "hamburg", subject: name, mode: "contains", limit: 0 }),
      ).rejects.toThrow(RangeError);
      await expect(
        placesRepository.search({
          query: "hamburg",
          subject: name,
          mode: "contains",
          limit: 5,
          cursor: "not-a-token",
        }),
      ).rejects.toThrow(SpindlePaginationError);
      await expect(
        placesRepository.search({
          query: "hamburg",
          subject: "not an expression" as unknown as SearchSubjectTarget<typeof places>,
          mode: "contains",
          limit: 5,
        }),
      ).rejects.toThrow(TypeError);

      for (const weights of ["name", () => "name", { E: [places.name] }, {}, { A: places.name }]) {
        await expect(
          placesRepository.search({
            query: "hamburg",
            subject: name,
            weights: weights as unknown as SearchWeights<typeof places>,
            mode: "contains",
            limit: 5,
          }),
        ).rejects.toThrow(TypeError);
      }

      await expect(
        placesRepository.search({
          query: "hamburg",
          subject: name,
          weights: [
            places.name,
            places.reference,
            places.formattedAddress,
            places.description,
            places.name,
          ],
          mode: "contains",
          limit: 5,
        }),
      ).rejects.toThrow(RangeError);

      const idCursor = encodeCursor([{ key: "id", direction: "asc" }], ["p_a"]);
      await expect(
        placesRepository.search({
          query: "hamburg",
          subject: name,
          mode: "contains",
          limit: 5,
          cursor: idCursor,
        }),
      ).rejects.toThrow(SpindlePaginationError);

      await expect(
        placesRepository.search({
          query: "hamburg",
          subject: name,
          mode: "unknown" as "contains",
          limit: 5,
        }),
      ).rejects.toThrow('unknown search mode "unknown"');
    });
  });

  describe("fuzzy mode", () => {
    it("matches case-insensitive substrings while prefix search stays unchanged", async () => {
      const baustoff = await seedPlace({ id: "p_baustoff", name: "Baustoffunion Hamburg" });
      await seedPlace({ id: "p_other", name: "Berlin Port" });

      const prefix = await placesRepository.search({ query: "union", subject, limit: 10 });
      expect(prefix.items).toEqual([]);

      for (const query of ["union", "UNION", "UnIoN", "stoffunion", "unio"]) {
        const page = await placesRepository.search({
          query,
          subject: (t) => t.name,
          mode: "fuzzy",
          limit: 10,
        });
        expect(page.items).toEqual([baustoff]);
      }
    });

    it("scores literal substring matches fully and breaks ties by id", async () => {
      await seedPlace({ id: "p_exact", name: "union" });
      await seedPlace({ id: "p_b", name: "Baustoffunion" });
      await seedPlace({ id: "p_a", name: "Baustoffunion" });
      await seedPlace({ id: "p_baustoff", name: "Baustoffunion" });

      const page = await placesRepository.search({
        query: "union",
        subject: (t) => t.name,
        mode: "fuzzy",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_a", "p_b", "p_baustoff", "p_exact"]);
    });

    it("ranks literal matches above typo matches scored by word similarity", async () => {
      await seedPlace({ id: "p_a_typo", name: "Baustofunion" });
      await seedPlace({ id: "p_z_literal", name: "Baustoffunion" });

      const page = await placesRepository.search({
        query: "Baustoffunion",
        subject: (t) => t.name,
        mode: "fuzzy",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_z_literal", "p_a_typo"]);
    });

    it("averages literal and typo token scores", async () => {
      await seedPlace({ id: "p_a_typo", name: "Baustofunion Hamburg" });
      await seedPlace({ id: "p_z_literal", name: "Baustoffunion Hamburg" });

      const page = await placesRepository.search({
        query: "baustoffunion hamburg",
        subject: (t) => t.name,
        mode: "fuzzy",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_z_literal", "p_a_typo"]);
    });

    it("ranks fields by the subject's implicit weights", async () => {
      await seedPlace({ id: "p_desc", name: "Other", description: "Hamburg" });
      await seedPlace({ id: "p_addr", name: "Other", formattedAddress: "Hamburg" });
      await seedPlace({ id: "p_name", name: "Hamburg" });

      const page = await placesRepository.search({
        query: "hamburg",
        subject,
        mode: "fuzzy",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_name", "p_addr", "p_desc"]);
    });

    it("ranks fields by explicit subject and request weights", async () => {
      await seedPlace({ id: "p_a_name", name: "Hamburg" });
      await seedPlace({ id: "p_z_desc", name: "Other", description: "Hamburg" });

      const byDescription = await placesRepository.search({
        query: "hamburg",
        subject: (t) => buildSearchSubject({ A: [t.description], C: [t.name] }),
        mode: "fuzzy",
        limit: 10,
      });
      expect(ids(byDescription.items)).toEqual(["p_z_desc", "p_a_name"]);

      const byRequestWeights = await placesRepository.search({
        query: "hamburg",
        subject,
        weights: (t) => ({ A: [t.description], B: [t.name] }),
        mode: "fuzzy",
        limit: 10,
      });
      expect(ids(byRequestWeights.items)).toEqual(["p_z_desc", "p_a_name"]);
    });

    it("ranks all four implicit weights above one another", async () => {
      await seedPlace({ id: "p_a", name: "Other", description: "target" });
      await seedPlace({ id: "p_b", name: "Other", formattedAddress: "target" });
      await seedPlace({ id: "p_c", name: "Other", reference: "target" });
      await seedPlace({ id: "p_d", name: "target" });
      const fourFieldSubject = (t: typeof places) =>
        buildSearchSubject([t.name, t.reference, t.formattedAddress, t.description]);

      const page = await placesRepository.search({
        query: "target",
        subject: fourFieldSubject,
        mode: "fuzzy",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_d", "p_c", "p_b", "p_a"]);
    });

    it("ranks fields grouped under the same weight equally", async () => {
      await seedPlace({ id: "p_name", name: "target" });
      await seedPlace({ id: "p_ref", name: "Other", reference: "target" });
      await seedPlace({ id: "p_a_desc", name: "Other", description: "target" });

      const page = await placesRepository.search({
        query: "target",
        subject: (t) => buildSearchSubject({ A: [t.name, t.reference], C: [t.description] }),
        mode: "fuzzy",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_name", "p_ref", "p_a_desc"]);
    });

    it("ranks typo matches by field weight", async () => {
      await seedPlace({ id: "p_a_desc", name: "Other", description: "Baustoffunion" });
      await seedPlace({ id: "p_z_name", name: "Baustoffunion" });

      const page = await placesRepository.search({
        query: "Baustofunion",
        subject,
        mode: "fuzzy",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_z_name", "p_a_desc"]);
    });

    it("scores literal matches per field while weights still order fields", async () => {
      await seedPlace({ id: "p_a_desc", name: "Other", description: "Baustoffunion" });
      await seedPlace({ id: "p_z_name", name: "Baustofunion" });

      const page = await placesRepository.search({
        query: "Baustoffunion",
        subject,
        mode: "fuzzy",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_z_name", "p_a_desc"]);
    });

    it("ranks multi-token matches across weighted fields", async () => {
      await seedPlace({ id: "p_low", name: "Other", description: "Hamburg Depot" });
      await seedPlace({ id: "p_split", name: "Hamburg", description: "Depot" });
      await seedPlace({ id: "p_high", name: "Hamburg Depot" });

      const page = await placesRepository.search({
        query: "hamburg depot",
        subject,
        mode: "fuzzy",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_high", "p_split", "p_low"]);
    });

    it("uses request weights to rank only and does not restrict which fields match", async () => {
      await seedPlace({ id: "p_a", name: "Hamburg" });
      await seedPlace({ id: "p_b", name: "Other", description: "Hamburg" });

      const page = await placesRepository.search({
        query: "hamburg",
        subject,
        weights: (t) => ({ D: [t.description] }),
        mode: "fuzzy",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_b", "p_a"]);
    });

    it("ranks matches in more weighted fields higher", async () => {
      await seedPlace({ id: "p_a_name", name: "Hamburg" });
      await seedPlace({ id: "p_z_both", name: "Hamburg", description: "Hamburg" });

      const page = await placesRepository.search({
        query: "hamburg",
        subject,
        mode: "fuzzy",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_z_both", "p_a_name"]);
    });

    it("matches on the text target only, even when weights name other fields", async () => {
      await seedPlace({ id: "p_ref", name: "Other", reference: "Hamburg" });

      const page = await placesRepository.search({
        query: "hamburg",
        subject,
        weights: (t) => ({ A: [t.reference] }),
        mode: "fuzzy",
        limit: 10,
      });

      expect(page.items).toEqual([]);
    });

    it("accepts static weights and SQL expression weight fields", async () => {
      await seedPlace({ id: "p_a", name: "Hamburg" });
      await seedPlace({ id: "p_b", name: "Other", description: "Hamburg" });

      const staticWeights = await placesRepository.search({
        query: "hamburg",
        subject,
        weights: { A: [places.description], B: [places.name] },
        mode: "fuzzy",
        limit: 10,
      });
      expect(ids(staticWeights.items)).toEqual(["p_b", "p_a"]);

      const arrayWeights = await placesRepository.search({
        query: "hamburg",
        subject,
        weights: [places.description, places.name],
        mode: "fuzzy",
        limit: 10,
      });
      expect(ids(arrayWeights.items)).toEqual(["p_b", "p_a"]);

      const expressionWeights = await placesRepository.search({
        query: "hamburg",
        subject,
        weights: (t) => ({ A: [sql`lower(${t.description})`] }),
        mode: "fuzzy",
        limit: 10,
      });
      expect(ids(expressionWeights.items)).toEqual(["p_b", "p_a"]);
    });

    it("matches every fuzzy token and accepts SQL, column and subject targets", async () => {
      const combined = await seedPlace({
        id: "p_combined",
        name: "Baustoffunion",
        description: "Hamburg Depot",
      });
      await seedPlace({ id: "p_partial", name: "Baustoffunion", description: "Berlin Port" });
      await seedPlace({ id: "p_empty", name: "Other", description: null });
      const combinedSubject = (t: typeof places) => buildSearchSubject([t.name, t.description]);

      const both = await placesRepository.search({
        query: "union depot",
        subject: combinedSubject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(both.items).toEqual([combined]);

      const missing = await placesRepository.search({
        query: "union münchen",
        subject: combinedSubject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(missing.items).toEqual([]);

      const byColumn = await placesRepository.search({
        query: "depot",
        subject: places.description,
        mode: "fuzzy",
        limit: 10,
      });
      expect(byColumn.items).toEqual([combined]);

      const byCallback = await placesRepository.search({
        query: "union",
        subject: (t) => t.name,
        mode: "fuzzy",
        limit: 10,
      });
      expect(ids(byCallback.items)).toEqual(["p_combined", "p_partial"]);
    });

    it("matches custom SQL text targets with plain and weighted ranking", async () => {
      await seedPlace({ id: "p_a", name: "Hamburg" });
      await seedPlace({ id: "p_b", name: "Other", description: "Hamburg" });
      const custom = (t: typeof places) =>
        sql`lower(${t.name} || ' ' || coalesce(${t.description}, ''))`;

      const plain = await placesRepository.search({
        query: "hamburg",
        subject: custom,
        mode: "fuzzy",
        limit: 10,
      });
      expect(ids(plain.items)).toEqual(["p_a", "p_b"]);

      const weighted = await placesRepository.search({
        query: "hamburg",
        subject: custom,
        weights: (t) => ({ A: [t.description], C: [t.name] }),
        mode: "fuzzy",
        limit: 10,
      });
      expect(ids(weighted.items)).toEqual(["p_b", "p_a"]);
    });

    it("matches fuzzy tokens with pg_trgm word similarity", async () => {
      const baustoff = await seedPlace({ id: "p_baustoff", name: "Baustoffunion Hamburg" });
      await seedPlace({ id: "p_other", name: "Hamburg Depot" });

      const page = await placesRepository.search({
        query: "Baustofunion",
        subject: (t) => t.name,
        mode: "fuzzy",
        limit: 10,
      });

      expect(page.items).toEqual([baustoff]);
    });

    it("matches every typo-tolerant token with AND semantics", async () => {
      const baustoff = await seedPlace({ id: "p_baustoff", name: "Baustoffunion Hamburg" });
      await seedPlace({ id: "p_berlin", name: "Baustoffunion Berlin" });

      const page = await placesRepository.search({
        query: "Baustofunion Hambur",
        subject: (t) => t.name,
        mode: "fuzzy",
        limit: 10,
      });

      expect(page.items).toEqual([baustoff]);
    });

    it("ignores tokens shorter than three characters", async () => {
      await seedPlace({ id: "p_baustoff", name: "Baustoffunion Hamburg" });
      await seedPlace({ id: "p_depot", name: "Hamburg Depot" });

      for (const query of ["un", "un de", "a b c"]) {
        const page = await placesRepository.search({
          query,
          subject: (t) => t.name,
          mode: "fuzzy",
          limit: 10,
        });
        expect(page.items).toEqual([]);
      }

      const mixed = await placesRepository.search({
        query: "un depot",
        subject: (t) => t.name,
        mode: "fuzzy",
        limit: 10,
      });
      expect(ids(mixed.items)).toEqual(["p_depot"]);

      const threeChars = await placesRepository.search({
        query: "ham",
        subject: (t) => t.name,
        mode: "fuzzy",
        limit: 10,
      });
      expect(ids(threeChars.items)).toEqual(["p_baustoff", "p_depot"]);
    });

    it("matches substrings, multiple tokens, normalized case and Unicode letters", async () => {
      const munich = await seedPlace({
        id: "p_munich",
        name: "München Hauptbahnhof",
        formattedAddress: "Bäckerei Straße",
      });
      await seedPlace({ id: "p_other", name: "Berlin Ostbahnhof" });

      const single = await placesRepository.search({
        query: "münch",
        subject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(single.items).toEqual([munich]);

      const multi = await placesRepository.search({
        query: "MÜNCHEN HAUPT",
        subject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(multi.items).toEqual([munich]);

      const address = await placesRepository.search({
        query: "bäck",
        subject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(address.items).toEqual([munich]);

      const partial = await placesRepository.search({
        query: "hamburg depot",
        subject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(partial.items).toEqual([]);

      const decomposed = await placesRepository.search({
        query: "Mu\u0308nchen",
        subject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(decomposed.items).toEqual([munich]);

      const shortOnly = await placesRepository.search({
        query: "mü",
        subject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(shortOnly.items).toEqual([]);

      const threeChars = await placesRepository.search({
        query: "mün",
        subject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(threeChars.items).toEqual([munich]);
    });

    it("combines matching with existing repository filters", async () => {
      const wanted = await seedPlace({
        id: "p_wanted",
        organizationId: "org_1",
        name: "Baustoffunion",
      });
      await seedPlace({ id: "p_other", organizationId: "org_2", name: "Baustoffunion" });

      const page = await placesRepository.search({
        where: { organizationId: "org_1" },
        query: "union",
        subject,
        mode: "fuzzy",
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
            subject,
            mode: "fuzzy",
            limit: 10,
          });
          expect(ids(page.items)).toEqual(["p_tx"]);

          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");

      const after = await placesRepository.search({
        query: "hamburg",
        subject,
        mode: "fuzzy",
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
        subject,
        mode: "fuzzy",
        limit: 2,
      });
      expect(ids(first.items)).toEqual(["p_a", "p_b"]);
      expect(first.nextCursor).toBeTypeOf("string");

      const second = await placesRepository.search({
        query: "hamburg depot",
        subject,
        mode: "fuzzy",
        limit: 2,
        cursor: first.nextCursor ?? undefined,
      });
      expect(ids(second.items)).toEqual(["p_c"]);
      expect(second.nextCursor).toBeNull();
    });

    it("breaks equal relevance ties by the requested orderBy", async () => {
      await seedPlace({ id: "p_1", name: "Hamburg Z" });
      await seedPlace({ id: "p_2", name: "Hamburg A" });
      await seedPlace({ id: "p_3", name: "Hamburg M" });

      const page = await placesRepository.search({
        query: "hamburg",
        subject: (t) => t.name,
        orderBy: { name: "desc" },
        mode: "fuzzy",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_1", "p_3", "p_2"]);
    });

    it("walks multiple pages without duplicates or gaps", async () => {
      await seedPlace({ id: "p_1", name: "Hamburg Depot Hamburg Hamburg" });
      await seedPlace({ id: "p_2", name: "Hamburg Depot" });
      await seedPlace({ id: "p_3", name: "Hamburg", formattedAddress: "Depot" });
      await seedPlace({ id: "p_4", name: "Other", description: "Hamburg Depot" });
      await seedPlace({ id: "p_5", name: "Hamburg Depot", reference: "Depot" });

      const all = await placesRepository.search({
        query: "hamburg depot",
        subject,
        mode: "fuzzy",
        limit: 100,
      });
      const walked: string[] = [];
      let cursor: string | undefined;

      for (let index = 0; index < 10; index++) {
        const page = await placesRepository.search({
          query: "hamburg depot",
          subject,
          mode: "fuzzy",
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

    it("returns an empty page when no row matches", async () => {
      await expect(
        placesRepository.search({ query: "hamburg", subject, mode: "fuzzy", limit: 10 }),
      ).resolves.toEqual({ items: [], nextCursor: null });
    });

    it("returns an empty page for empty and punctuation-only queries", async () => {
      await seedPlace();

      for (const query of ["", "   ", "!!! --- ;;;", "& | ! ( ) :*", "%%%", "___", "\\"]) {
        await expect(
          placesRepository.search({
            query,
            subject,
            mode: "fuzzy",
            limit: 5,
          }),
        ).resolves.toEqual({ items: [], nextCursor: null });
      }
    });

    it("strips ILIKE wildcards from tokens", async () => {
      await seedPlace({ id: "p_100", name: "Hamburg 100" });
      await seedPlace({ id: "p_200", name: "Hamburg 200" });

      const page = await placesRepository.search({
        query: "100%",
        subject: (t) => t.name,
        mode: "fuzzy",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_100"]);
    });

    it("treats search operators as text and keeps SQL injection as a bound value", async () => {
      const both = await seedPlace({ id: "p_both", name: "Hamburg Depot" });
      const hamburg = await seedPlace({ id: "p_hamburg", name: "Hamburg Port" });
      const berlin = await seedPlace({ id: "p_berlin", name: "Berlin" });

      const orQuery = await placesRepository.search({
        query: "hamburg | port",
        subject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(orQuery.items).toEqual([hamburg]);

      const negated = await placesRepository.search({
        query: "!berlin",
        subject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(negated.items).toEqual([berlin]);

      const prefixed = await placesRepository.search({
        query: "hamburg:* & depot:*",
        subject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(prefixed.items).toEqual([both]);

      const injected = await placesRepository.search({
        query: "hamburg'; drop table places; --",
        subject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(injected.items).toEqual([]);
      await expect(placesRepository.count({})).resolves.toBe(3);
    });

    it("splits tokens on punctuation and collapses repeated tokens", async () => {
      const both = await seedPlace({ id: "p_both", name: "Hamburg Depot" });
      await seedPlace({ id: "p_port", name: "Hamburg Port" });

      const punctuated = await placesRepository.search({
        query: "hamburg-depot",
        subject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(punctuated.items).toEqual([both]);

      const possessive = await placesRepository.search({
        query: "Hamburg's Depot",
        subject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(possessive.items).toEqual([both]);

      const repeated = await placesRepository.search({
        query: "  hamburg   hamburg   depot  ",
        subject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(repeated.items).toEqual([both]);
    });

    it("matches a Drizzle-built trigram expression index and proves eligibility with EXPLAIN", async () => {
      const captured: Array<{ query: string; params: unknown[] }> = [];
      const loggedDb = drizzle(client, {
        logger: {
          logQuery(query, params) {
            captured.push({ query, params });
          },
        },
      });
      const repository = PostgresRepository.of(loggedDb, trigramPlaces);
      const trigramSubject = (t: typeof trigramPlaces) =>
        buildSearchSubject([t.name, t.formattedAddress, t.description]);

      await repository.insert({
        id: "p_baustoff",
        organizationId: "org_1",
        name: "Baustoffunion Hamburg",
        reference: null,
        formattedAddress: null,
        description: null,
      });
      captured.length = 0;

      const page = await repository.search({
        query: "union",
        subject: trigramSubject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(ids(page.items)).toEqual(["p_baustoff"]);

      const searchQuery = captured.find(({ query }) => query.includes("word_similarity"));
      expect(searchQuery).toBeDefined();
      if (!searchQuery) throw new Error("expected a captured fuzzy search query");
      expect(searchQuery.query).toContain(
        renderIndexExpression(trigramSubject(trigramPlaces).text()),
      );
      expect(
        await explainWithSequentialScanDisabled(client, searchQuery.query, searchQuery.params),
      ).toContain("trigram_places_search_trgm");

      captured.length = 0;
      const weightedSubject = (t: typeof trigramPlaces) =>
        buildSearchSubject({ A: [t.name], B: [t.formattedAddress], C: [t.description] });
      const weightedPage = await repository.search({
        query: "union",
        subject: weightedSubject,
        mode: "fuzzy",
        limit: 10,
      });
      expect(ids(weightedPage.items)).toEqual(["p_baustoff"]);

      const weightedQuery = captured.find(({ query }) => query.includes("word_similarity"));
      expect(weightedQuery).toBeDefined();
      if (!weightedQuery) throw new Error("expected a captured weighted fuzzy search query");
      expect(weightedQuery.query).toContain("* 0.4");
      expect(
        await explainWithSequentialScanDisabled(client, weightedQuery.query, weightedQuery.params),
      ).toContain("trigram_places_search_trgm");
    });

    it("indexes a generated search text column and proves eligibility with EXPLAIN", async () => {
      const captured: Array<{ query: string; params: unknown[] }> = [];
      const loggedDb = drizzle(client, {
        logger: {
          logQuery(query, params) {
            captured.push({ query, params });
          },
        },
      });
      const repository = PostgresRepository.of(loggedDb, generatedTextPlaces);

      const named = await repository.insert({
        id: "p_baustoff",
        organizationId: "org_1",
        name: "Baustoffunion",
        formattedAddress: "Hamburg Depot",
        description: null,
      });
      expect(named.searchText).toBe("Baustoffunion Hamburg Depot ");
      await repository.insert({
        id: "p_other",
        organizationId: "org_1",
        name: "Berlin Port",
        formattedAddress: null,
        description: null,
      });
      captured.length = 0;

      const page = await repository.search({
        query: "Baustofunion",
        subject: (t) => t.searchText,
        mode: "fuzzy",
        limit: 10,
      });
      expect(ids(page.items)).toEqual(["p_baustoff"]);

      const searchQuery = captured.find(({ query }) => query.includes("word_similarity"));
      expect(searchQuery).toBeDefined();
      if (!searchQuery) throw new Error("expected a captured generated text search query");
      expect(searchQuery.query).toContain(`"generated_text_places"."search_text"`);
      expect(
        await explainWithSequentialScanDisabled(client, searchQuery.query, searchQuery.params),
      ).toContain("generated_text_places_search_trgm");
    });

    it("ranks a generated search text column with explicit weights", async () => {
      const captured: Array<{ query: string; params: unknown[] }> = [];
      const loggedDb = drizzle(client, {
        logger: {
          logQuery(query, params) {
            captured.push({ query, params });
          },
        },
      });
      const repository = PostgresRepository.of(loggedDb, generatedTextPlaces);
      await repository.insert({
        id: "p_a_name",
        organizationId: "org_1",
        name: "Baustoffunion",
        formattedAddress: null,
        description: null,
      });
      await repository.insert({
        id: "p_z_desc",
        organizationId: "org_1",
        name: "Other",
        formattedAddress: null,
        description: "Baustoffunion",
      });
      captured.length = 0;

      const page = await repository.search({
        query: "baustoffunion",
        subject: (t) => t.searchText,
        weights: (t) => ({ A: [t.description], C: [t.name] }),
        mode: "fuzzy",
        limit: 10,
      });

      expect(ids(page.items)).toEqual(["p_z_desc", "p_a_name"]);

      const searchQuery = captured.find(({ query }) => query.includes("word_similarity"));
      expect(searchQuery).toBeDefined();
      if (!searchQuery) throw new Error("expected a captured weighted generated text query");
      expect(searchQuery.query).toContain("* 0.2");
      expect(
        await explainWithSequentialScanDisabled(client, searchQuery.query, searchQuery.params),
      ).toContain("generated_text_places_search_trgm");
    });

    it("rejects invalid limits, malformed cursors, incompatible orders, bad relevance and invalid fuzzy subjects", async () => {
      await seedPlace({ id: "p_a" });
      await seedPlace({ id: "p_b" });
      const name = (t: typeof places) => t.name;

      await expect(
        placesRepository.search({ query: "union", subject: name, mode: "fuzzy", limit: 0 }),
      ).rejects.toThrow(RangeError);
      await expect(
        placesRepository.search({
          query: "union",
          subject: name,
          mode: "fuzzy",
          limit: 5,
          cursor: "not-a-token",
        }),
      ).rejects.toThrow(SpindlePaginationError);

      const idCursor = encodeCursor([{ key: "id", direction: "asc" }], ["p_a"]);
      await expect(
        placesRepository.search({
          query: "union",
          subject: name,
          mode: "fuzzy",
          limit: 5,
          cursor: idCursor,
        }),
      ).rejects.toThrow(SpindlePaginationError);

      const regular = await placesRepository.paginate({ limit: 1 });
      await expect(
        placesRepository.search({
          query: "union",
          subject: name,
          mode: "fuzzy",
          limit: 1,
          cursor: regular.nextCursor ?? undefined,
        }),
      ).rejects.toThrow(SpindlePaginationError);

      for (const relevance of [null, "0.5", true, { $date: 1 }]) {
        const cursor = token({
          o: [
            ["$search.relevance.fuzzy", "desc"],
            ["id", "asc"],
          ],
          v: [relevance, "p_a"],
        });

        await expect(
          placesRepository.search({
            query: "union",
            subject: name,
            mode: "fuzzy",
            limit: 5,
            cursor,
          }),
        ).rejects.toThrow(SpindlePaginationError);
      }

      await expect(
        placesRepository.search({
          query: "union",
          subject: "not an expression" as unknown as SearchSubjectTarget<typeof places>,
          mode: "fuzzy",
          limit: 5,
        }),
      ).rejects.toThrow(TypeError);

      for (const weights of ["name", () => "name", { E: [places.name] }, {}, { A: places.name }]) {
        await expect(
          placesRepository.search({
            query: "union",
            subject: name,
            weights: weights as unknown as SearchWeights<typeof places>,
            mode: "fuzzy",
            limit: 5,
          }),
        ).rejects.toThrow(TypeError);
      }

      await expect(
        placesRepository.search({
          query: "union",
          subject: name,
          weights: [
            places.name,
            places.reference,
            places.formattedAddress,
            places.description,
            places.name,
          ],
          mode: "fuzzy",
          limit: 5,
        }),
      ).rejects.toThrow(RangeError);

      await expect(
        placesRepository.search({
          query: "union",
          subject: name,
          mode: "unknown" as "fuzzy",
          limit: 5,
        }),
      ).rejects.toThrow(TypeError);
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
        subject: (t) => t.name,
        mode: "fuzzy",
        limit: 10,
      });

      expect(page.items).toEqual([
        { id: "r_1", name: "Hamburg Depot", rank: 7, relevance: 3 },
        { id: "r_2", name: "Hamburg Depot", rank: 2, relevance: 9 },
      ]);
    });
  });

  it("reuses one subject across prefix, contains and fuzzy searches", async () => {
    await seedPlace({ id: "p_depot", name: "Hauptdepot 42" });
    await seedPlace({ id: "p_other", name: "Berlin Port" });
    const reused = buildSearchSubject([places.name, places.formattedAddress, places.description]);

    const prefix = await placesRepository.search({
      query: "hauptdepot",
      subject: reused,
      limit: 10,
    });
    expect(ids(prefix.items)).toEqual(["p_depot"]);

    const contains = await placesRepository.search({
      query: "42",
      subject: reused,
      mode: "contains",
      limit: 10,
    });
    expect(ids(contains.items)).toEqual(["p_depot"]);

    const fuzzy = await placesRepository.search({
      query: "Hauptdepott",
      subject: reused,
      mode: "fuzzy",
      limit: 10,
    });
    expect(ids(fuzzy.items)).toEqual(["p_depot"]);
  });
});
