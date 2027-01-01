import {
  decodeCursor,
  encodeCursor,
  type OrderBy,
  SpindlePaginationError,
} from "@softzweig/spindle-core/repository";
import { is, SQL, sql } from "drizzle-orm";
import { customType, getTableConfig, integer, PgDialect, pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, it } from "vitest";
import {
  buildSearchSubject,
  buildSearchText,
  buildSearchVector,
  createSearchSubject,
  PostgresRepository,
  type SearchColumns,
  SearchSubject,
  type SearchSubjectFactory,
  type SearchSubjectTarget,
  type SearchWeights,
  searchTextIndex,
  searchVectorIndex,
  type WeightedSearchFields,
} from "../../src/pg-core/index.js";
import { renderIndexExpression } from "../support/drizzle-ddl.js";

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

type PlaceColumns = SearchColumns<"name" | "description">;

const placeSearch: SearchSubjectFactory<PlaceColumns> = (t, config) =>
  buildSearchSubject({ A: [t.name], C: [t.description] }, { config });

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
    expect(() => buildSearchVector([])).toThrow("search subject requires at least one field");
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

describe("buildSearchText", () => {
  it("coalesces fields and concatenates them with spaces", () => {
    const { sql: text, params } = render(
      buildSearchText([places.name, places.formattedAddress, places.description]),
    );

    expect(text).toBe(
      `coalesce("name", '') || ' ' || coalesce("formatted_address", '') || ` +
        `' ' || coalesce("description", '')`,
    );
    expect(params).toEqual([]);
  });

  it("accepts SQL expressions and uses bare column names for index compatibility", () => {
    const { sql: text } = render(buildSearchText([places.name, sql`lower(${places.reference})`]));

    expect(text).toBe(`coalesce("name", '') || ' ' || coalesce(lower("places"."reference"), '')`);
  });

  it("groups fields under explicit weights in weight order", () => {
    const { sql: text, params } = render(
      buildSearchText({ C: [places.description], A: [places.name] }),
    );

    expect(text).toBe(`coalesce("name", '') || ' ' || coalesce("description", '')`);
    expect(params).toEqual([]);
  });

  it("backs a Drizzle generatedAlwaysAs column", () => {
    const searchableText = pgTable("searchable_text", {
      id: text("id").primaryKey(),
      name: text("name").notNull(),
      address: text("address"),
      searchText: text("search_text").generatedAlwaysAs(
        (): SQL => buildSearchText([searchableText.name, searchableText.address]),
      ),
    });
    const column = getTableConfig(searchableText).columns.find(
      (candidate) => candidate.name === "search_text",
    );
    expect(column?.generated?.type).toBe("always");

    const raw = column?.generated?.as;
    const expression = typeof raw === "function" ? raw() : raw;
    const rendered = render(expression as SQL);
    expect(rendered.sql).toBe(`coalesce("name", '') || ' ' || coalesce("address", '')`);
    expect(rendered.params).toEqual([]);
  });

  it("rejects empty and invalid inputs", () => {
    expect(() => buildSearchText([])).toThrow(RangeError);
    expect(() => buildSearchText([])).toThrow("search subject requires at least one field");
    expect(() => buildSearchText("name" as unknown as (typeof places.name)[])).toThrow(TypeError);
    expect(() => buildSearchText("name" as unknown as (typeof places.name)[])).toThrow(
      "search subject expects an array of fields or a weighted field object",
    );
    expect(() => buildSearchText(["name"] as unknown as (typeof places.name)[])).toThrow(TypeError);
    expect(() =>
      buildSearchText([
        places.name,
        places.reference,
        places.formattedAddress,
        places.description,
        places.name,
      ]),
    ).toThrow(RangeError);
    expect(() => buildSearchText({ E: [places.name] } as unknown as WeightedSearchFields)).toThrow(
      TypeError,
    );
    expect(() => buildSearchText({} as WeightedSearchFields)).toThrow(TypeError);
    expect(() => buildSearchText({ A: places.name } as unknown as WeightedSearchFields)).toThrow(
      TypeError,
    );
  });
});

describe("buildSearchSubject", () => {
  it("builds vector and text expressions matching the helper functions", () => {
    const subject = buildSearchSubject([places.name, places.formattedAddress]);

    expect(subject).toBeInstanceOf(SearchSubject);
    expect(render(subject.vector()).sql).toBe(
      render(buildSearchVector([places.name, places.formattedAddress])).sql,
    );
    expect(render(subject.text()).sql).toBe(
      render(buildSearchText([places.name, places.formattedAddress])).sql,
    );
    expect(subject.config).toBe("simple");
    expect(subject.parts).toEqual([
      { weight: "A", field: places.name },
      { weight: "B", field: places.formattedAddress },
    ]);
  });

  it("memoizes each expression lazily across calls", () => {
    const subject = buildSearchSubject([places.name]);

    expect(subject.vector()).toBe(subject.vector());
    expect(subject.text()).toBe(subject.text());
    expect(subject.vector()).not.toBe(subject.text());
  });

  it("carries a custom text search configuration for vector()", () => {
    const subject = buildSearchSubject([places.name], { config: "english" });

    expect(subject.config).toBe("english");
    expect(render(subject.vector()).sql).toBe(
      `setweight(to_tsvector('english', coalesce("name", '')), 'A')`,
    );
    expect(render(subject.text()).sql).toBe(`coalesce("name", '')`);
  });
});

describe("createSearchSubject", () => {
  it("builds a factory from a column key union", () => {
    const search = createSearchSubject<"name" | "description">((t) => ({
      A: [t.name],
      C: [t.description],
    }));
    const subject = search(places);

    expect(subject).toBeInstanceOf(SearchSubject);
    expect(render(subject.vector()).sql).toBe(
      render(buildSearchVector({ A: [places.name], C: [places.description] })).sql,
    );
    expect(render(subject.text()).sql).toBe(
      render(buildSearchText({ A: [places.name], C: [places.description] })).sql,
    );
  });

  it("builds a factory from a columns object type", () => {
    const search = createSearchSubject<PlaceColumns>((t) => ({
      A: [t.name],
      C: [t.description],
    }));

    expect(search(places).parts).toEqual([
      { weight: "A", field: places.name },
      { weight: "C", field: places.description },
    ]);
  });

  it("pins its own configuration and otherwise uses the supplied one", () => {
    const defaulted = createSearchSubject<"name">((t) => [t.name]);
    const pinned = createSearchSubject<"name">((t) => [t.name], { config: "english" });

    expect(defaulted(places).config).toBe("simple");
    expect(defaulted(places, "german").config).toBe("german");
    expect(pinned(places, "german").config).toBe("english");
  });
});

describe("search index helpers", () => {
  const tsvector = customType<{ data: string; driverData: string }>({
    dataType: () => "tsvector",
  });
  const indexed = pgTable(
    "indexed",
    {
      id: text("id").primaryKey(),
      name: text("name").notNull(),
      description: text("description"),
      summary: text("summary"),
      searchVector: tsvector("search_vector"),
    },
    (t) => [
      searchTextIndex("indexed_search_trgm", buildSearchSubject([t.name, t.description])),
      searchTextIndex("indexed_column_trgm", t.summary),
      searchVectorIndex("indexed_search_gin", buildSearchSubject([t.name, t.description])),
      searchVectorIndex("indexed_wrapped_gin", sql`(${t.searchVector})`),
      searchVectorIndex("indexed_column_gin", t.searchVector),
    ],
  );

  const indexConfig = (name: string) =>
    getTableConfig(indexed).indexes.find((candidate) => candidate.config.name === name)?.config;

  const indexSql = (name: string) => {
    const config = indexConfig(name);
    expect(config?.method).toBe("gin");
    const [column] = config?.columns ?? [];
    expect(column).toBeDefined();
    if (!column || !is(column, SQL)) throw new Error("expected a SQL index expression");

    return renderIndexExpression(column);
  };

  it("builds a GIN trigram expression index", () => {
    expect(indexSql("indexed_search_trgm")).toBe(
      `(coalesce("name", '') || ' ' || coalesce("description", '')) gin_trgm_ops`,
    );
  });

  it("builds a GIN trigram index over a text column", () => {
    expect(indexSql("indexed_column_trgm")).toBe(`("summary") gin_trgm_ops`);
  });

  it("builds a GIN tsvector expression index", () => {
    expect(indexSql("indexed_search_gin")).toBe(
      `(setweight(to_tsvector('simple', coalesce("name", '')), 'A') || ` +
        `setweight(to_tsvector('simple', coalesce("description", '')), 'B'))`,
    );
  });

  it("accepts wrapped and direct tsvector columns", () => {
    expect(indexSql("indexed_wrapped_gin")).toBe(`(("search_vector"))`);
    expect(indexSql("indexed_column_gin")).toBe(`("search_vector")`);
  });

  it("rejects non-expression inputs", () => {
    expect(() => searchTextIndex("idx", "name" as unknown as SQL)).toThrow(TypeError);
    expect(() => searchVectorIndex("idx", null as unknown as SQL)).toThrow(TypeError);
  });

  it("builds both index expressions from a typed column factory", () => {
    const factoryIndexed = pgTable(
      "factory_indexed",
      {
        id: text("id").primaryKey(),
        name: text("name").notNull(),
        description: text("description"),
      },
      (t) => [
        searchTextIndex("factory_indexed_trgm", placeSearch(t)),
        searchVectorIndex("factory_indexed_gin", placeSearch(t)),
      ],
    );
    const configs = getTableConfig(factoryIndexed).indexes.map((index) => index.config);
    const expression = (name: string) => {
      const config = configs.find((candidate) => candidate.name === name);
      const [column] = config?.columns ?? [];
      if (!column || !is(column, SQL)) throw new Error("expected a SQL index expression");
      return renderIndexExpression(column);
    };

    expect(expression("factory_indexed_trgm")).toBe(
      `(coalesce("name", '') || ' ' || coalesce("description", '')) gin_trgm_ops`,
    );
    expect(expression("factory_indexed_gin")).toBe(
      `(setweight(to_tsvector('simple', coalesce("name", '')), 'A') || ` +
        `setweight(to_tsvector('simple', coalesce("description", '')), 'C'))`,
    );
  });
});

describe("PostgresRepository.search", () => {
  const subject = (t: typeof places) => buildSearchSubject([t.name, t.formattedAddress]);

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
      subject,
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
    expect(text).toContain(`as "$spindle.search.relevance"`);
    expect(text.match(/ts_rank\(/g)).toHaveLength(1);
    expect(text).toMatch(/order by "\$spindle\.search\.relevance" desc, "places"\."id" asc/);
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
      subject,
      limit: 1,
    });

    expect(page.items).toEqual([first]);
    expect(decodeCursor(page.nextCursor ?? "")).toEqual({
      order: [
        { key: "$search.relevance.prefix", direction: "desc" },
        { key: "id", direction: "asc" },
      ],
      values: [0.9, "p_1"],
    });
  });

  it("continues after the score and id, one row past the page", async () => {
    const { repository, queries } = createRepository();
    const cursor = encodeCursor(
      [
        { key: "$search.relevance.prefix", direction: "desc" },
        { key: "id", direction: "asc" },
      ],
      [0.62, "p_1"],
    );

    await repository.search({
      query: "hamburg depot",
      subject,
      limit: 3,
      cursor,
    });

    const text = queries[0]?.sql ?? "";
    expect(text).toContain(`::double precision < $`);
    expect(text).toContain(`"places"."id" > $`);
    expect(text).toMatch(/order by "\$spindle\.search\.relevance" desc, "places"\."id" asc/);
    expect(queries[0]?.params).toContain(0.62);
    expect(queries[0]?.params).toContain("p_1");
    expect(queries[0]?.params).toContain(4);
  });

  it("keeps relevance first and breaks ties by the requested orderBy", async () => {
    const first = place({ id: "p_1" });
    const second = place({ id: "p_2" });
    const { repository, queries } = createRepository(() => [
      placeRow(first, 0.9),
      placeRow(second, 0.4),
    ]);

    const page = await repository.search({
      query: "hamburg depot",
      subject,
      orderBy: { name: "desc" },
      limit: 1,
    });

    expect(page.items).toEqual([first]);
    expect(decodeCursor(page.nextCursor ?? "")).toEqual({
      order: [
        { key: "$search.relevance.prefix", direction: "desc" },
        { key: "name", direction: "desc" },
        { key: "id", direction: "desc" },
      ],
      values: [0.9, "Hamburg Depot", "p_1"],
    });

    const text = queries[0]?.sql ?? "";
    expect(text).toMatch(
      /order by "\$spindle\.search\.relevance" desc, "places"\."name" desc, "places"\."id" desc/,
    );
  });

  it("applies every orderBy key in order and carries them in the cursor", async () => {
    const first = place({ id: "p_1" });
    const second = place({ id: "p_2" });
    const { repository, queries } = createRepository(() => [
      placeRow(first, 0.9),
      placeRow(second, 0.4),
    ]);

    const page = await repository.search({
      query: "hamburg depot",
      subject,
      orderBy: { organizationId: "asc", name: "desc" },
      limit: 1,
    });

    expect(decodeCursor(page.nextCursor ?? "")).toEqual({
      order: [
        { key: "$search.relevance.prefix", direction: "desc" },
        { key: "organizationId", direction: "asc" },
        { key: "name", direction: "desc" },
        { key: "id", direction: "desc" },
      ],
      values: [0.9, "org_1", "Hamburg Depot", "p_1"],
    });

    const text = queries[0]?.sql ?? "";
    expect(text).toMatch(
      /order by "\$spindle\.search\.relevance" desc, "places"\."organization_id" asc, "places"\."name" desc, "places"\."id" desc/,
    );
  });

  it("continues after the orderBy keys when relevance ties", async () => {
    const { repository, queries } = createRepository();
    const cursor = encodeCursor(
      [
        { key: "$search.relevance.prefix", direction: "desc" },
        { key: "name", direction: "desc" },
        { key: "id", direction: "desc" },
      ],
      [0.62, "Hamburg Depot", "p_1"],
    );

    await repository.search({
      query: "hamburg depot",
      subject,
      orderBy: { name: "desc" },
      limit: 3,
      cursor,
    });

    const text = queries[0]?.sql ?? "";
    expect(text).toContain(`"places"."name" < $`);
    expect(text).toContain(`"places"."id" < $`);
    expect(queries[0]?.params).toEqual(expect.arrayContaining([0.62, "Hamburg Depot", "p_1", 4]));
  });

  it("rejects a reserved search key and a columnless orderBy before querying", async () => {
    const { repository, queries } = createRepository();

    for (const orderBy of [
      { "$search.relevance": "asc" },
      { "$search.relevance.prefix": "asc" },
      { missing: "asc" },
    ]) {
      await expect(
        repository.search({
          query: "hamburg",
          subject,
          orderBy: orderBy as unknown as OrderBy<Place>,
          limit: 5,
        }),
      ).rejects.toThrow(SpindlePaginationError);
    }

    expect(queries).toEqual([]);
  });

  it("returns an empty page without querying when there are no search tokens", async () => {
    for (const query of ["", "   ", " ,.;!? --", "💥"]) {
      const { repository, queries } = createRepository();

      await expect(repository.search({ query, subject, limit: 5 })).resolves.toEqual({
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
      subject,
      limit: 5,
    });
    await repository.search({
      query: "hamburg & depot | !berlin:*",
      subject,
      limit: 5,
    });
    await repository.search({
      query: "hamburg'; drop table places; --",
      subject,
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
      subject: (t, config) => buildSearchSubject([t.name], { config }),
      limit: 5,
    });
    await repository.search({
      query: "running",
      subject: buildSearchSubject([places.name], { config: "english" }),
      limit: 5,
    });

    expect(queries[0]?.sql).toContain(`to_tsquery('english', $`);
    expect(queries[0]?.sql).toContain(`to_tsvector('english', coalesce(`);
    expect(queries[0]?.params).toContain("running:*");
    expect(queries[1]?.sql).toContain(`to_tsquery('english', $`);
    expect(queries[1]?.sql).toContain(`to_tsvector('english', coalesce(`);
    expect(queries[1]?.params).toContain("running:*");
  });

  it("accepts a column factory and forwards the request configuration", async () => {
    const { repository, queries } = createRepository();

    await repository.search({
      query: "hamburg",
      subject: placeSearch,
      config: "english",
      limit: 5,
    });

    const vector = render(
      buildSearchVector({ A: [places.name], C: [places.description] }, { config: "english" }),
    );
    expect(queries[0]?.sql).toContain(vector.sql);
    expect(queries[0]?.sql).toContain(`to_tsquery('english', $`);
    expect(queries[0]?.params).toContain("hamburg:*");
  });

  it("accepts a factory created with createSearchSubject and forwards the configuration", async () => {
    const nameSearch = createSearchSubject<"name">((t) => ({ A: [t.name] }));
    const { repository, queries } = createRepository();

    await repository.search({
      query: "hamburg",
      subject: nameSearch,
      config: "english",
      limit: 5,
    });

    expect(queries[0]?.sql).toContain(
      render(buildSearchVector({ A: [places.name] }, { config: "english" })).sql,
    );
    expect(queries[0]?.sql).toContain(`to_tsquery('english', $`);
    expect(queries[0]?.params).toContain("hamburg:*");
  });

  it("accepts custom SQL vectors and existing tsvector columns directly", async () => {
    const { repository, queries } = createRepository();
    const custom = (t: typeof places) => sql`to_tsvector('english', coalesce(${t.name}, ''))`;

    await repository.search({ query: "hamburg", subject: custom, limit: 5 });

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
      subject: documents.search,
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
      subject: (t) => buildSearchSubject([t.name]),
      limit: 1,
    });

    expect(page.items).toEqual([first]);
    expect(page.items[0]).not.toHaveProperty("$spindle.search.relevance");
    expect(decodeCursor(page.nextCursor ?? "")).toEqual({
      order: [
        { key: "$search.relevance.prefix", direction: "desc" },
        { key: "id", direction: "asc" },
      ],
      values: [0.9, "r_1"],
    });
  });

  it("moves the projected relevance alias when a column has the same property name", async () => {
    const collision = pgTable("collision", {
      id: text("id").primaryKey(),
      "$spindle.search.relevance": text("relevance").notNull(),
    });
    const queries: Query[] = [];
    const repository = PostgresRepository.of(createProxy(queries), collision);

    await repository.search({
      query: "hamburg",
      subject: (t) => buildSearchSubject([t["$spindle.search.relevance"]]),
      limit: 5,
    });

    const sqlText = queries[0]?.sql ?? "";
    expect(sqlText).toContain(`as "_$spindle.search.relevance"`);
    expect(sqlText).toMatch(/order by "_\$spindle\.search\.relevance" desc/);
  });

  it("rejects invalid limits, malformed cursors and incompatible cursor orders", async () => {
    const { repository, queries } = createRepository();

    await expect(repository.search({ query: "hamburg", subject, limit: 0 })).rejects.toThrow(
      RangeError,
    );
    await expect(
      repository.search({ query: "hamburg", subject, limit: 5, cursor: "nope" }),
    ).rejects.toThrow(SpindlePaginationError);

    const idCursor = encodeCursor([{ key: "id", direction: "asc" }], ["p_1"]);
    await expect(
      repository.search({
        query: "hamburg",
        subject,
        limit: 5,
        cursor: idCursor,
      }),
    ).rejects.toThrow(SpindlePaginationError);
    expect(queries).toEqual([]);
  });

  it("rejects a cursor issued for another search mode before querying", async () => {
    const { repository, queries } = createRepository();
    const name = (t: typeof places) => t.name;
    const prefixCursor = encodeCursor(
      [
        { key: "$search.relevance.prefix", direction: "desc" },
        { key: "id", direction: "asc" },
      ],
      [0.62, "p_1"],
    );
    const containsCursor = encodeCursor(
      [
        { key: "$search.relevance.contains", direction: "desc" },
        { key: "id", direction: "asc" },
      ],
      [1, "p_1"],
    );

    await expect(
      repository.search({
        query: "hamburg",
        subject: name,
        mode: "contains",
        limit: 5,
        cursor: prefixCursor,
      }),
    ).rejects.toThrow(SpindlePaginationError);
    await expect(
      repository.search({
        query: "hamburg",
        subject: name,
        mode: "fuzzy",
        limit: 5,
        cursor: containsCursor,
      }),
    ).rejects.toThrow(SpindlePaginationError);
    await expect(
      repository.search({
        query: "hamburg",
        subject,
        limit: 5,
        cursor: containsCursor,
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
            ["$search.relevance.prefix", "desc"],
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
          subject,
          limit: 5,
          cursor: token(relevance),
        }),
      ).rejects.toThrow(SpindlePaginationError);
    }

    expect(queries).toEqual([]);
  });

  it("rejects non-finite cursor numbers before querying", async () => {
    const { repository, queries } = createRepository();
    const raw = (values: string) =>
      Buffer.from(
        `{"o":[["$search.relevance.prefix","desc"],["id","asc"]],"v":[${values}]}`,
        "utf8",
      ).toString("base64url");

    for (const cursor of [raw('1e999, "p_1"'), raw("0.6, 1e999")]) {
      await expect(
        repository.search({ query: "hamburg", subject, limit: 5, cursor }),
      ).rejects.toThrow(SpindlePaginationError);
    }

    expect(queries).toEqual([]);
  });

  it("rejects null and malformed order values in search cursors before querying", async () => {
    const { repository, queries } = createRepository();
    const token = (value: unknown) =>
      Buffer.from(
        JSON.stringify({
          o: [
            ["$search.relevance.prefix", "desc"],
            ["id", "asc"],
          ],
          v: [0.6, value],
        }),
        "utf8",
      ).toString("base64url");

    for (const value of [null, {}, []]) {
      await expect(
        repository.search({
          query: "hamburg",
          subject,
          limit: 5,
          cursor: token(value),
        }),
      ).rejects.toThrow(SpindlePaginationError);
    }

    expect(queries).toEqual([]);
  });

  it("accepts finite numeric ids in search cursors", async () => {
    const numeric = pgTable("numeric_places", {
      id: integer("id").primaryKey(),
      name: text("name").notNull(),
    });
    const queries: Query[] = [];
    const repository = PostgresRepository.of(createProxy(queries), numeric);
    const cursor = encodeCursor(
      [
        { key: "$search.relevance.prefix", direction: "desc" },
        { key: "id", direction: "asc" },
      ],
      [0.6, 42],
    );

    await repository.search({
      query: "hamburg",
      subject: (t) => buildSearchSubject([t.name]),
      limit: 5,
      cursor,
    });

    expect(queries[0]?.params).toContain(42);
  });

  it("accepts an explicit prefix mode and rejects unknown modes", async () => {
    const { repository, queries } = createRepository();

    await repository.search({ query: "hamburg", subject, mode: "prefix", limit: 5 });
    expect(queries[0]?.sql).toContain("@@ to_tsquery");

    await expect(
      repository.search({
        query: "hamburg",
        subject,
        mode: "unknown" as "prefix",
        limit: 5,
      }),
    ).rejects.toThrow('unknown search mode "unknown"');
  });

  it("matches contains tokens as case-insensitive substrings, including short tokens", async () => {
    const { repository, queries } = createRepository();

    await repository.search({
      where: { organizationId: "org_1" },
      query: "  UNION  42 ",
      subject: (t) => t.name,
      mode: "contains",
      limit: 5,
    });

    expect(queries).toHaveLength(1);
    const text = queries[0]?.sql ?? "";
    expect(text).toContain(`("places"."name") ilike '%' || $`);
    expect(text.match(/ilike/g)).toHaveLength(2);
    expect(text).not.toContain("<%");
    expect(text).not.toContain("word_similarity");
    expect(text).not.toContain("case when");
    expect(text).toContain("1::double precision");
    expect(text).toContain(`as "$spindle.search.relevance"`);
    expect(text).toContain(`"places"."organization_id" = $`);
    expect(text).toMatch(/order by "\$spindle\.search\.relevance" desc, "places"\."id" asc/);
    expect(text).not.toContain("union");
    expect(text).not.toContain("42");
    expect(queries[0]?.params).toEqual(expect.arrayContaining(["org_1", "union", "42", 6]));
    expect(queries[0]?.params).not.toContain("union 42");
  });

  it("accepts SQL expressions, built search subjects and columns as contains targets", async () => {
    const { repository, queries } = createRepository();
    const combined = (t: typeof places) => sql`lower(${t.name})`;
    const built = (t: typeof places) => buildSearchSubject([t.name, t.description]);

    await repository.search({
      query: "union",
      subject: combined,
      mode: "contains",
      limit: 5,
    });
    await repository.search({
      query: "union",
      subject: built,
      mode: "contains",
      limit: 5,
    });
    await repository.search({
      query: "union",
      subject: places.name,
      mode: "contains",
      limit: 5,
    });

    expect(queries[0]?.sql).toContain(`(lower("places"."name")) ilike`);
    expect(queries[1]?.sql).toContain(
      `(coalesce("name", '') || ' ' || coalesce("description", '')) ilike`,
    );
    expect(queries[2]?.sql).toContain(`("places"."name") ilike`);
  });

  it("ranks contains matches by weighted literal field coverage", async () => {
    const { repository, queries } = createRepository();

    await repository.search({
      query: "union",
      subject: (t) => buildSearchSubject([t.name, t.description]),
      mode: "contains",
      limit: 5,
    });
    await repository.search({
      query: "union",
      subject: (t) => buildSearchSubject({ A: [t.name], C: [t.description] }),
      mode: "contains",
      limit: 5,
    });

    const implicit = queries[0]?.sql ?? "";
    expect(implicit).toContain(
      `(coalesce("name", '') || ' ' || coalesce("description", '')) ilike`,
    );
    expect(implicit).toMatch(
      /\(case when coalesce\("places"\."name", ''\) ilike '%' \|\| \$\d+ \|\| '%' then 1::double precision else 0::double precision end\) \* 1/,
    );
    expect(implicit).toMatch(
      /\(case when coalesce\("places"\."description", ''\) ilike '%' \|\| \$\d+ \|\| '%' then 1::double precision else 0::double precision end\) \* 0\.4/,
    );
    expect(implicit).toMatch(/\) \/ \(\$\d+ \* \(1 \+ 0\.4\)\)/);
    expect(implicit).not.toContain("word_similarity");
    expect(implicit).not.toContain("<%");

    const explicit = queries[1]?.sql ?? "";
    expect(explicit).toMatch(
      /\(case when coalesce\("places"\."description", ''\) ilike '%' \|\| \$\d+ \|\| '%' then 1::double precision else 0::double precision end\) \* 0\.2/,
    );
    expect(explicit).toMatch(/\) \/ \(\$\d+ \* \(1 \+ 0\.2\)\)/);
    expect(explicit).not.toContain("word_similarity");
  });

  it("ranks contains matches by explicit request weights over the text target", async () => {
    const { repository, queries } = createRepository();

    await repository.search({
      query: "union",
      subject: (t) => t.name,
      weights: (t) => ({ B: [t.name], D: [t.description] }),
      mode: "contains",
      limit: 5,
    });

    const text = queries[0]?.sql ?? "";
    expect(text).toContain(`("places"."name") ilike`);
    expect(text).toMatch(
      /\(case when coalesce\("places"\."name", ''\) ilike '%' \|\| \$\d+ \|\| '%' then 1::double precision else 0::double precision end\) \* 0\.4/,
    );
    expect(text).toMatch(
      /\(case when coalesce\("places"\."description", ''\) ilike '%' \|\| \$\d+ \|\| '%' then 1::double precision else 0::double precision end\) \* 0\.1/,
    );
    expect(text).toMatch(/\) \/ \(\$\d+ \* \(0\.4 \+ 0\.1\)\)/);
    expect(text).not.toContain("word_similarity");
    expect(text).not.toContain("<%");
  });

  it("lets request weights override the fields a subject carries", async () => {
    const { repository, queries } = createRepository();

    await repository.search({
      query: "union",
      subject: (t) => buildSearchSubject([t.name, t.description]),
      weights: (t) => ({ D: [t.description] }),
      mode: "contains",
      limit: 5,
    });

    const text = queries[0]?.sql ?? "";
    expect(text).toMatch(
      /\(case when coalesce\("places"\."description", ''\) ilike '%' \|\| \$\d+ \|\| '%' then 1::double precision else 0::double precision end\) \* 0\.1/,
    );
    expect(text).toMatch(/\) \/ \(\$\d+ \* \(0\.1\)\)/);
  });

  it("returns a contains entity page and continues after the score and id", async () => {
    const first = place({ id: "p_1" });
    const second = place({ id: "p_2" });
    const { repository, queries } = createRepository(() => [
      placeRow(first, 1),
      placeRow(second, 1),
    ]);
    const cursor = encodeCursor(
      [
        { key: "$search.relevance.contains", direction: "desc" },
        { key: "id", direction: "asc" },
      ],
      [1, "p_1"],
    );

    const page = await repository.search({
      query: "hamburg",
      subject: (t) => t.name,
      mode: "contains",
      limit: 1,
      cursor,
    });

    expect(page.items).toEqual([first]);
    expect(decodeCursor(page.nextCursor ?? "")).toEqual({
      order: [
        { key: "$search.relevance.contains", direction: "desc" },
        { key: "id", direction: "asc" },
      ],
      values: [1, "p_1"],
    });

    const text = queries[0]?.sql ?? "";
    expect(text).toContain(`1::double precision < $`);
    expect(text).toContain(`"places"."id" > $`);
    expect(text).toMatch(/order by "\$spindle\.search\.relevance" desc, "places"\."id" asc/);
    expect(queries[0]?.params).toEqual(expect.arrayContaining([1, "p_1", 2]));
  });

  it("returns an empty contains page without querying when there are no tokens", async () => {
    for (const query of ["", "   ", " ,.;!? --", "💥"]) {
      const { repository, queries } = createRepository();

      await expect(
        repository.search({
          query,
          subject: (t) => t.name,
          mode: "contains",
          limit: 5,
        }),
      ).resolves.toEqual({ items: [], nextCursor: null });
      expect(queries).toEqual([]);
    }
  });

  it("rejects invalid contains subjects and weights before querying", async () => {
    const { repository, queries } = createRepository();

    for (const invalid of ["name", () => "name", null]) {
      await expect(
        repository.search({
          query: "union",
          subject: invalid as unknown as SearchSubjectTarget<typeof places>,
          mode: "contains",
          limit: 5,
        }),
      ).rejects.toThrow(TypeError);
    }

    for (const weights of ["name", () => "name", { E: [places.name] }, {}, { A: places.name }]) {
      await expect(
        repository.search({
          query: "union",
          subject: (t) => t.name,
          weights: weights as unknown as SearchWeights<typeof places>,
          mode: "contains",
          limit: 5,
        }),
      ).rejects.toThrow(TypeError);
    }

    await expect(
      repository.search({
        query: "union",
        subject: (t) => t.name,
        weights: {} as SearchWeights<typeof places>,
        mode: "contains",
        limit: 5,
      }),
    ).rejects.toThrow("search weights requires at least one field");

    expect(queries).toEqual([]);
  });

  it("matches each fuzzy token by substring or word similarity and averages token scores", async () => {
    const { repository, queries } = createRepository();

    await repository.search({
      where: { organizationId: "org_1" },
      query: "  UNION  stoff ",
      subject: (t) => t.name,
      mode: "fuzzy",
      limit: 5,
    });

    expect(queries).toHaveLength(1);
    const text = queries[0]?.sql ?? "";
    expect(text).toContain(`(("places"."name") ilike '%' || $`);
    expect(text.match(/ilike/g)).toHaveLength(4);
    expect(text.match(/<% /g)).toHaveLength(2);
    expect(text.match(/word_similarity\(/g)).toHaveLength(2);
    expect(text.match(/case when /g)).toHaveLength(2);
    expect(text).toMatch(
      /case when \("places"\."name"\) ilike '%' \|\| \$\d+ \|\| '%' then 1::double precision else word_similarity\(\$\d+, \("places"\."name"\)\)::double precision end \+ case when /,
    );
    expect(text).toMatch(/end\) \/ \$\d+ as "\$spindle\.search\.relevance"/);
    expect(text).toContain("::double precision");
    expect(text).toContain(`"places"."organization_id" = $`);
    expect(text).toMatch(/order by "\$spindle\.search\.relevance" desc, "places"\."id" asc/);
    expect(text).not.toContain("union");
    expect(text).not.toContain("stoff");
    expect(queries[0]?.params).toEqual(expect.arrayContaining(["org_1", "union", "stoff", 2, 6]));
    expect(queries[0]?.params).not.toContain("union stoff");
  });

  it("accepts SQL expressions, built search subjects and columns as fuzzy targets", async () => {
    const { repository, queries } = createRepository();
    const combined = (t: typeof places) => sql`lower(${t.name})`;
    const built = (t: typeof places) => buildSearchSubject([t.name, t.description]);

    await repository.search({
      query: "union",
      subject: combined,
      mode: "fuzzy",
      limit: 5,
    });
    await repository.search({
      query: "union",
      subject: built,
      mode: "fuzzy",
      limit: 5,
    });
    await repository.search({
      query: "union",
      subject: places.name,
      mode: "fuzzy",
      limit: 5,
    });

    expect(queries[0]?.sql).toContain(`(lower("places"."name")) ilike`);
    expect(queries[1]?.sql).toContain(
      `(coalesce("name", '') || ' ' || coalesce("description", '')) ilike`,
    );
    expect(queries[2]?.sql).toContain(`("places"."name") ilike`);
  });

  it("ranks fuzzy matches by weighted per-field token scores", async () => {
    const { repository, queries } = createRepository();

    await repository.search({
      query: "union",
      subject: (t) => buildSearchSubject([t.name, t.description]),
      mode: "fuzzy",
      limit: 5,
    });
    await repository.search({
      query: "union",
      subject: (t) => buildSearchSubject({ A: [t.name], C: [t.description] }),
      mode: "fuzzy",
      limit: 5,
    });

    const implicit = queries[0]?.sql ?? "";
    expect(implicit).toMatch(
      /case when \(coalesce\("name", ''\) \|\| ' ' \|\| coalesce\("description", ''\)\) ilike '%' \|\| \$\d+ \|\| '%' then /,
    );
    expect(implicit).toMatch(
      /\(case when coalesce\("places"\."name", ''\) ilike '%' \|\| \$\d+ \|\| '%' then 1::double precision else 0::double precision end\) \* 1/,
    );
    expect(implicit).toMatch(
      /\(case when coalesce\("places"\."description", ''\) ilike '%' \|\| \$\d+ \|\| '%' then 1::double precision else 0::double precision end\) \* 0\.4/,
    );
    expect(implicit).toMatch(
      /word_similarity\(\$\d+, coalesce\("places"\."name", ''\)\)::double precision \* 1/,
    );
    expect(implicit).toMatch(
      /word_similarity\(\$\d+, coalesce\("places"\."description", ''\)\)::double precision \* 0\.4/,
    );
    expect(implicit).toMatch(/\) \/ \(\$\d+ \* \(1 \+ 0\.4\)\)/);

    const explicit = queries[1]?.sql ?? "";
    expect(explicit).toMatch(
      /\(case when coalesce\("places"\."description", ''\) ilike '%' \|\| \$\d+ \|\| '%' then 1::double precision else 0::double precision end\) \* 0\.2/,
    );
    expect(explicit).toMatch(
      /word_similarity\(\$\d+, coalesce\("places"\."description", ''\)\)::double precision \* 0\.2/,
    );
    expect(explicit).toMatch(/\) \/ \(\$\d+ \* \(1 \+ 0\.2\)\)/);
  });

  it("ranks fuzzy matches by explicit request weights over the text target", async () => {
    const { repository, queries } = createRepository();

    await repository.search({
      query: "union",
      subject: (t) => t.name,
      weights: (t) => ({ B: [t.name], D: [t.description] }),
      mode: "fuzzy",
      limit: 5,
    });

    const text = queries[0]?.sql ?? "";
    expect(text).toContain(`("places"."name") ilike`);
    expect(text).toMatch(/case when \("places"\."name"\) ilike '%' \|\| \$\d+ \|\| '%' then /);
    expect(text).toMatch(
      /\(case when coalesce\("places"\."name", ''\) ilike '%' \|\| \$\d+ \|\| '%' then 1::double precision else 0::double precision end\) \* 0\.4/,
    );
    expect(text).toMatch(
      /\(case when coalesce\("places"\."description", ''\) ilike '%' \|\| \$\d+ \|\| '%' then 1::double precision else 0::double precision end\) \* 0\.1/,
    );
    expect(text).toMatch(
      /word_similarity\(\$\d+, coalesce\("places"\."name", ''\)\)::double precision \* 0\.4/,
    );
    expect(text).toMatch(
      /word_similarity\(\$\d+, coalesce\("places"\."description", ''\)\)::double precision \* 0\.1/,
    );
    expect(text).toMatch(/\) \/ \(\$\d+ \* \(0\.4 \+ 0\.1\)\)/);
  });

  it("rejects invalid fuzzy ranking weights before querying", async () => {
    const { repository, queries } = createRepository();

    for (const weights of ["name", () => "name", { E: [places.name] }, {}, { A: places.name }]) {
      await expect(
        repository.search({
          query: "union",
          subject: (t) => t.name,
          weights: weights as unknown as SearchWeights<typeof places>,
          mode: "fuzzy",
          limit: 5,
        }),
      ).rejects.toThrow(TypeError);
    }

    expect(queries).toEqual([]);
  });

  it("drops fuzzy tokens shorter than three characters", async () => {
    const { repository, queries } = createRepository();

    await expect(
      repository.search({
        query: "a ab",
        subject: (t) => t.name,
        mode: "fuzzy",
        limit: 5,
      }),
    ).resolves.toEqual({ items: [], nextCursor: null });
    expect(queries).toEqual([]);

    await repository.search({
      query: "un depot",
      subject: (t) => t.name,
      mode: "fuzzy",
      limit: 5,
    });

    const text = queries[0]?.sql ?? "";
    expect(text.match(/ilike/g)).toHaveLength(2);
    expect(text.match(/<% /g)).toHaveLength(1);
    expect(queries[0]?.params).not.toContain("un");
    expect(queries[0]?.params).toContain("depot");
  });

  it("returns a fuzzy entity page and continues after the score and id", async () => {
    const first = place({ id: "p_1" });
    const second = place({ id: "p_2" });
    const { repository, queries } = createRepository(() => [
      placeRow(first, 0.9),
      placeRow(second, 0.4),
    ]);
    const cursor = encodeCursor(
      [
        { key: "$search.relevance.fuzzy", direction: "desc" },
        { key: "id", direction: "asc" },
      ],
      [0.62, "p_1"],
    );

    const page = await repository.search({
      query: "hamburg",
      subject: (t) => t.name,
      mode: "fuzzy",
      limit: 1,
      cursor,
    });

    expect(page.items).toEqual([first]);
    expect(decodeCursor(page.nextCursor ?? "")).toEqual({
      order: [
        { key: "$search.relevance.fuzzy", direction: "desc" },
        { key: "id", direction: "asc" },
      ],
      values: [0.9, "p_1"],
    });

    const text = queries[0]?.sql ?? "";
    expect(text).toMatch(/\/ \$\d+ < \$/);
    expect(text).toContain(`"places"."id" > $`);
    expect(text).toMatch(/order by "\$spindle\.search\.relevance" desc, "places"\."id" asc/);
    expect(queries[0]?.params).toEqual(expect.arrayContaining([0.62, "p_1", 2]));
  });

  it("returns an empty fuzzy page without querying when there are no tokens", async () => {
    for (const query of ["", "   ", " ,.;!? --", "💥"]) {
      const { repository, queries } = createRepository();

      await expect(
        repository.search({
          query,
          subject: (t) => t.name,
          mode: "fuzzy",
          limit: 5,
        }),
      ).resolves.toEqual({ items: [], nextCursor: null });
      expect(queries).toEqual([]);
    }
  });

  it("rejects invalid fuzzy subjects before querying", async () => {
    const { repository, queries } = createRepository();

    for (const invalid of ["name", () => "name", null]) {
      await expect(
        repository.search({
          query: "union",
          subject: invalid as unknown as SearchSubjectTarget<typeof places>,
          mode: "fuzzy",
          limit: 5,
        }),
      ).rejects.toThrow(TypeError);
    }

    expect(queries).toEqual([]);
  });
});
