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
  buildSearchText,
  buildSearchVector,
  PostgresRepository,
  type SearchText,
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
    expect(() => buildSearchVector([])).toThrow("buildSearchVector requires at least one field");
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
    expect(() => buildSearchText([])).toThrow("buildSearchText requires at least one field");
    expect(() => buildSearchText("name" as unknown as (typeof places.name)[])).toThrow(TypeError);
    expect(() => buildSearchText("name" as unknown as (typeof places.name)[])).toThrow(
      "buildSearchText expects an array of fields or a weighted field object",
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
      searchTextIndex("indexed_search_trgm", buildSearchText([t.name, t.description])),
      searchTextIndex("indexed_column_trgm", t.summary),
      searchVectorIndex("indexed_search_gin", buildSearchVector([t.name, t.description])),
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
      vector,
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
      vector,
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
      vector,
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
      vector,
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
      vector,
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
          vector,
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
      vector: (t) => buildSearchVector([t["$spindle.search.relevance"]]),
      limit: 5,
    });

    const sqlText = queries[0]?.sql ?? "";
    expect(sqlText).toContain(`as "_$spindle.search.relevance"`);
    expect(sqlText).toMatch(/order by "_\$spindle\.search\.relevance" desc/);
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

  it("rejects a cursor issued for another search mode before querying", async () => {
    const { repository, queries } = createRepository();
    const text = (t: typeof places) => t.name;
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
        text,
        mode: "contains",
        limit: 5,
        cursor: prefixCursor,
      }),
    ).rejects.toThrow(SpindlePaginationError);
    await expect(
      repository.search({
        query: "hamburg",
        text,
        mode: "fuzzy",
        limit: 5,
        cursor: containsCursor,
      }),
    ).rejects.toThrow(SpindlePaginationError);
    await expect(
      repository.search({
        query: "hamburg",
        vector,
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
          vector,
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
        repository.search({ query: "hamburg", vector, limit: 5, cursor }),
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
          vector,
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
      vector: (t) => buildSearchVector([t.name]),
      limit: 5,
      cursor,
    });

    expect(queries[0]?.params).toContain(42);
  });

  it("accepts an explicit prefix mode and rejects unknown modes", async () => {
    const { repository, queries } = createRepository();

    await repository.search({ query: "hamburg", vector, mode: "prefix", limit: 5 });
    expect(queries[0]?.sql).toContain("@@ to_tsquery");

    await expect(
      repository.search({
        query: "hamburg",
        vector,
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
      text: (t) => t.name,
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

  it("accepts SQL expressions, built search text and columns as contains text", async () => {
    const { repository, queries } = createRepository();
    const combined = (t: typeof places) => sql`lower(${t.name})`;
    const text = (t: typeof places) => buildSearchText([t.name, t.description]);

    await repository.search({
      query: "union",
      text: combined,
      mode: "contains",
      limit: 5,
    });
    await repository.search({
      query: "union",
      text,
      mode: "contains",
      limit: 5,
    });
    await repository.search({
      query: "union",
      text: places.name,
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
      text: (t) => buildSearchText([t.name, t.description]),
      mode: "contains",
      limit: 5,
    });
    await repository.search({
      query: "union",
      text: (t) => buildSearchText({ A: [t.name], C: [t.description] }),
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
      text: (t) => t.name,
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
      text: (t) => t.name,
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
          text: (t) => t.name,
          mode: "contains",
          limit: 5,
        }),
      ).resolves.toEqual({ items: [], nextCursor: null });
      expect(queries).toEqual([]);
    }
  });

  it("rejects invalid contains text expressions and weights before querying", async () => {
    const { repository, queries } = createRepository();

    for (const text of ["name", () => "name", null]) {
      await expect(
        repository.search({
          query: "union",
          text: text as unknown as SearchText<typeof places>,
          mode: "contains",
          limit: 5,
        }),
      ).rejects.toThrow(TypeError);
    }

    for (const weights of ["name", () => "name", { E: [places.name] }, {}, { A: places.name }]) {
      await expect(
        repository.search({
          query: "union",
          text: (t) => t.name,
          weights: weights as unknown as SearchWeights<typeof places>,
          mode: "contains",
          limit: 5,
        }),
      ).rejects.toThrow(TypeError);
    }

    await expect(
      repository.search({
        query: "union",
        text: (t) => t.name,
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
      text: (t) => t.name,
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

  it("accepts SQL expressions, built search text and columns as fuzzy text", async () => {
    const { repository, queries } = createRepository();
    const combined = (t: typeof places) => sql`lower(${t.name})`;
    const text = (t: typeof places) => buildSearchText([t.name, t.description]);

    await repository.search({
      query: "union",
      text: combined,
      mode: "fuzzy",
      limit: 5,
    });
    await repository.search({
      query: "union",
      text,
      mode: "fuzzy",
      limit: 5,
    });
    await repository.search({
      query: "union",
      text: places.name,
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
      text: (t) => buildSearchText([t.name, t.description]),
      mode: "fuzzy",
      limit: 5,
    });
    await repository.search({
      query: "union",
      text: (t) => buildSearchText({ A: [t.name], C: [t.description] }),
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
      text: (t) => t.name,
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
          text: (t) => t.name,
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
        text: (t) => t.name,
        mode: "fuzzy",
        limit: 5,
      }),
    ).resolves.toEqual({ items: [], nextCursor: null });
    expect(queries).toEqual([]);

    await repository.search({
      query: "un depot",
      text: (t) => t.name,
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
      text: (t) => t.name,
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
          text: (t) => t.name,
          mode: "fuzzy",
          limit: 5,
        }),
      ).resolves.toEqual({ items: [], nextCursor: null });
      expect(queries).toEqual([]);
    }
  });

  it("rejects invalid fuzzy text expressions before querying", async () => {
    const { repository, queries } = createRepository();

    for (const text of ["name", () => "name", null]) {
      await expect(
        repository.search({
          query: "union",
          text: text as unknown as SearchText<typeof places>,
          mode: "fuzzy",
          limit: 5,
        }),
      ).rejects.toThrow(TypeError);
    }

    expect(queries).toEqual([]);
  });
});
