import {
  decodeCursor,
  encodeCursor,
  SpindlePaginationError,
} from "@softzweig/spindle-core/repository";
import { type SQL, sql } from "drizzle-orm";
import { customType, getTableConfig, integer, PgDialect, pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, it } from "vitest";
import { PostgresRepository } from "../../src/pg-core/repositories.js";
import { buildSearchVector, type WeightedSearchFields } from "../../src/pg-core/search.js";

type Query = { sql: string; params: unknown[] };

const createProxy = (queries: Query[], answer: () => unknown[][] = () => []) =>
  drizzle(async (statement, params) => {
    queries.push({ sql: statement, params });

    return { rows: answer() };
  });

const places = pgTable("places", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  name: text("name").notNull(),
  reference: text("reference"),
  formattedAddress: text("formatted_address"),
  description: text("description"),
});

type Place = typeof places.$inferSelect;

const place = (overrides: Partial<Place> = {}): Place => ({
  id: "p_1",
  organizationId: "org_1",
  name: "Hamburg Depot",
  reference: null,
  formattedAddress: null,
  description: null,
  ...overrides,
});

/** One pg-proxy answer row in the order the search projection selects columns, then rank. */
const placeRow = (entity: Place, relevance: number) => [
  entity.id,
  entity.organizationId,
  entity.name,
  entity.reference,
  entity.formattedAddress,
  entity.description,
  relevance,
];

const dialect = new PgDialect();
const render = (expression: SQL) => dialect.sqlToQuery(expression);

describe("buildSearchVector", () => {
  it("assigns weights A through D by implicit field position", () => {
    const { sql: text, params } = render(
      buildSearchVector([
        places.name,
        places.reference,
        places.formattedAddress,
        places.description,
      ]),
    );

    expect(text).toBe(
      `setweight(to_tsvector('simple', coalesce("name", '')), 'A') || ` +
        `setweight(to_tsvector('simple', coalesce("reference", '')), 'B') || ` +
        `setweight(to_tsvector('simple', coalesce("formatted_address", '')), 'C') || ` +
        `setweight(to_tsvector('simple', coalesce("description", '')), 'D')`,
    );
    expect(params).toEqual([]);
  });

  it("groups fields under explicit weights in weight order", () => {
    const { sql: text, params } = render(
      buildSearchVector({
        A: [places.name, places.reference],
        C: [places.description],
      }),
    );

    expect(text).toBe(
      `setweight(to_tsvector('simple', coalesce("name", '')), 'A') || ` +
        `setweight(to_tsvector('simple', coalesce("reference", '')), 'A') || ` +
        `setweight(to_tsvector('simple', coalesce("description", '')), 'C')`,
    );
    expect(params).toEqual([]);
  });

  it("coalesces nullable fields and accepts SQL expressions", () => {
    const { sql: text } = render(buildSearchVector([places.reference, sql`lower(${places.name})`]));

    expect(text).toContain(`coalesce("reference", '')`);
    expect(text).toContain(`coalesce(lower("places"."name"), '')`);
  });

  it("embeds a custom text search configuration as a constant", () => {
    const { sql: text, params } = render(buildSearchVector([places.name], { config: "english" }));

    expect(text).toBe(`setweight(to_tsvector('english', coalesce("name", '')), 'A')`);
    expect(params).toEqual([]);
  });

  it("backs a Drizzle generatedAlwaysAs column", () => {
    const tsvector = customType<{ data: string; driverData: string }>({
      dataType: () => "tsvector",
    });
    const searchable = pgTable("searchable", {
      id: text("id").primaryKey(),
      name: text("name").notNull(),
      address: text("address"),
      searchVector: tsvector("search_vector").generatedAlwaysAs(
        (): SQL => buildSearchVector([searchable.name, searchable.address]),
      ),
    });
    const column = getTableConfig(searchable).columns.find(
      (candidate) => candidate.name === "search_vector",
    );
    const generated = column?.generated;
    expect(generated?.type).toBe("always");

    const raw = generated?.as;
    const expression = typeof raw === "function" ? raw() : raw;
    const rendered = render(expression as SQL);
    expect(rendered.sql).toBe(
      `setweight(to_tsvector('simple', coalesce("name", '')), 'A') || ` +
        `setweight(to_tsvector('simple', coalesce("address", '')), 'B')`,
    );
    expect(rendered.params).toEqual([]);
  });

  it("rejects invalid implicit and explicit inputs", () => {
    expect(() => buildSearchVector([])).toThrow(RangeError);
    expect(() =>
      buildSearchVector([
        places.name,
        places.reference,
        places.formattedAddress,
        places.description,
        places.name,
      ]),
    ).toThrow(RangeError);
    expect(() => buildSearchVector(["name"] as unknown as (typeof places.name)[])).toThrow(
      TypeError,
    );
    expect(() =>
      buildSearchVector({ E: [places.name] } as unknown as WeightedSearchFields),
    ).toThrow(TypeError);
    expect(() => buildSearchVector({} as WeightedSearchFields)).toThrow(TypeError);
    expect(() => buildSearchVector({ A: places.name } as unknown as WeightedSearchFields)).toThrow(
      TypeError,
    );
  });

  it("rejects a configuration that is not an identifier", () => {
    expect(() =>
      buildSearchVector([places.name], { config: "simple'); drop table places; --" }),
    ).toThrow(TypeError);
    expect(() => buildSearchVector([places.name], { config: "" })).toThrow(TypeError);
  });
});

describe("PostgresRepository.search", () => {
  const vector = (t: typeof places) => buildSearchVector([t.name, t.formattedAddress]);

  const createRepository = (answer: () => unknown[][] = () => []) => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(createProxy(queries, answer), places);

    return { repository, queries };
  };

  it("matches and ranks through where() and orders by relevance then id", async () => {
    const { repository, queries } = createRepository();

    await repository.search({
      where: { organizationId: "org_1" },
      query: "Hamburg Depot",
      vector,
      limit: 5,
    });

    expect(queries).toHaveLength(1);
    const text = queries[0]?.sql ?? "";
    const vectorExpression = render(buildSearchVector([places.name, places.formattedAddress]));
    expect(vectorExpression.params).toEqual([]);
    expect(text).toContain(vectorExpression.sql);
    expect(text).not.toContain("::regconfig");
    expect(text).toContain(`"places"."organization_id" = $`);
    expect(text).toContain(`@@ to_tsquery('simple', $`);
    expect(text).toContain(`ts_rank(`);
    expect(text).toContain(`::double precision`);
    expect(text).toMatch(/order by ts_rank\(.+\)::double precision desc, "places"\."id" asc/);
    expect(queries[0]?.params).toContain("org_1");
    expect(queries[0]?.params).toContain("hamburg:* & depot:*");
    expect(queries[0]?.params).not.toContain("simple");
    expect(queries[0]?.params).toContain(6);
  });

  it("returns an entity page and encodes relevance and id in the cursor", async () => {
    const first = place({ id: "p_1" });
    const second = place({ id: "p_2" });
    const { repository } = createRepository(() => [placeRow(first, 0.9), placeRow(second, 0.4)]);

    const page = await repository.search({
      query: "hamburg depot",
      vector,
      limit: 1,
    });

    expect(page.items).toEqual([first]);
    expect(decodeCursor(page.nextCursor ?? "")).toEqual({
      order: [
        { key: "$search.relevance", direction: "desc" },
        { key: "id", direction: "asc" },
      ],
      values: [0.9, "p_1"],
    });
  });

  it("continues after the score and id, one row past the page", async () => {
    const { repository, queries } = createRepository();
    const cursor = encodeCursor(
      [
        { key: "$search.relevance", direction: "desc" },
        { key: "id", direction: "asc" },
      ],
      [0.62, "p_1"],
    );

    await repository.search({
      query: "hamburg depot",
      vector,
      limit: 3,
      cursor,
    });

    const text = queries[0]?.sql ?? "";
    expect(text).toContain(`::double precision < $`);
    expect(text).toContain(`"places"."id" > $`);
    expect(queries[0]?.params).toContain(0.62);
    expect(queries[0]?.params).toContain("p_1");
    expect(queries[0]?.params).toContain(4);
  });

  it("returns an empty page without querying when there are no search tokens", async () => {
    for (const query of ["", "   ", " ,.;!? --", "💥"]) {
      const { repository, queries } = createRepository();

      await expect(repository.search({ query, vector, limit: 5 })).resolves.toEqual({
        items: [],
        nextCursor: null,
      });
      expect(queries).toEqual([]);
    }
  });

  it("normalizes case and Unicode and strips query operators from user input", async () => {
    const { repository, queries } = createRepository();

    await repository.search({
      query: "  MÜNCHEN Hafenstraße  ",
      vector,
      limit: 5,
    });
    await repository.search({
      query: "hamburg & depot | !berlin:*",
      vector,
      limit: 5,
    });
    await repository.search({
      query: "hamburg'; drop table places; --",
      vector,
      limit: 5,
    });

    expect(queries[0]?.params).toContain("münchen:* & hafenstraße:*");
    expect(queries[1]?.params).toContain("hamburg:* & depot:* & berlin:*");
    expect(queries[1]?.sql).not.toContain("!berlin");
    expect(queries[2]?.params).toContain("hamburg:* & drop:* & table:* & places:*");
    expect(queries[2]?.sql).not.toContain("drop table");
  });

  it("uses a custom configuration in the tsquery and the vector", async () => {
    const { repository, queries } = createRepository();

    await repository.search({
      query: "running",
      config: "english",
      vector: (t, config) => buildSearchVector([t.name], { config }),
      limit: 5,
    });

    expect(queries[0]?.sql).toContain(`to_tsquery('english', $`);
    expect(queries[0]?.sql).toContain(`to_tsvector('english', coalesce(`);
    expect(queries[0]?.params).toContain("running:*");
  });

  it("accepts custom SQL vectors and existing tsvector columns directly", async () => {
    const { repository, queries } = createRepository();
    const custom = (t: typeof places) => sql`to_tsvector('english', coalesce(${t.name}, ''))`;

    await repository.search({ query: "hamburg", vector: custom, limit: 5 });

    expect(queries[0]?.sql).toContain(`to_tsvector('english', coalesce(`);

    const searchVector = customType<{ data: string; driverData: string }>({
      dataType: () => "tsvector",
    });
    const documents = pgTable("documents", {
      id: text("id").primaryKey(),
      title: text("title").notNull(),
      search: searchVector("search"),
    });
    const documentQueries: Query[] = [];
    const documentsRepository = PostgresRepository.of(createProxy(documentQueries), documents);

    await documentsRepository.search({
      query: "hamburg",
      vector: documents.search,
      limit: 5,
    });

    expect(documentQueries[0]?.sql).toContain(`"documents"."search" @@ to_tsquery('simple', $`);
  });

  it("keeps entity fields named rank and relevance and cursors on the score", async () => {
    const ranked = pgTable("ranked", {
      id: text("id").primaryKey(),
      name: text("name").notNull(),
      rank: integer("rank").notNull(),
      relevance: integer("relevance").notNull(),
    });
    const first = { id: "r_1", name: "Hamburg", rank: 7, relevance: 3 };
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [
        ["r_1", "Hamburg", 7, 3, 0.9],
        ["r_2", "Hamburg", 5, 1, 0.4],
      ]),
      ranked,
    );

    const page = await repository.search({
      query: "hamburg",
      vector: (t) => buildSearchVector([t.name]),
      limit: 1,
    });

    expect(page.items).toEqual([first]);
    expect(page.items[0]).not.toHaveProperty("$spindle.search.relevance");
    expect(decodeCursor(page.nextCursor ?? "")).toEqual({
      order: [
        { key: "$search.relevance", direction: "desc" },
        { key: "id", direction: "asc" },
      ],
      values: [0.9, "r_1"],
    });
  });

  it("rejects invalid limits, malformed cursors and incompatible cursor orders", async () => {
    const { repository, queries } = createRepository();

    await expect(repository.search({ query: "hamburg", vector, limit: 0 })).rejects.toThrow(
      RangeError,
    );
    await expect(
      repository.search({ query: "hamburg", vector, limit: 5, cursor: "nope" }),
    ).rejects.toThrow(SpindlePaginationError);

    const idCursor = encodeCursor([{ key: "id", direction: "asc" }], ["p_1"]);
    await expect(
      repository.search({
        query: "hamburg",
        vector,
        limit: 5,
        cursor: idCursor,
      }),
    ).rejects.toThrow(SpindlePaginationError);
    expect(queries).toEqual([]);
  });

  it("rejects non-numeric relevance cursor values before querying", async () => {
    const { repository, queries } = createRepository();
    const token = (relevance: unknown) =>
      Buffer.from(
        JSON.stringify({
          o: [
            ["$search.relevance", "desc"],
            ["id", "asc"],
          ],
          v: [relevance, "p_1"],
        }),
        "utf8",
      ).toString("base64url");

    for (const relevance of [null, "0.6", true, { $date: 1 }]) {
      await expect(
        repository.search({
          query: "hamburg",
          vector,
          limit: 5,
          cursor: token(relevance),
        }),
      ).rejects.toThrow(SpindlePaginationError);
    }

    expect(queries).toEqual([]);
  });
});
