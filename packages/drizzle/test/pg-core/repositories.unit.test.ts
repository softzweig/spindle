import type { Page } from "@softzweig/spindle-core/repository";
import { json, jsonb, pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, expectTypeOf, it, test } from "vitest";
import type { Asset } from "../../../core/test/contract/repository.contract.js";
import { type JsonPatch, mergeJson, mergeJsonDeep } from "../../src/pg-core/json.js";
import { PostgresRepository } from "../../src/pg-core/repositories.js";
import type { RowEntity } from "../../src/repository.js";
import { type AssetFilter, assets } from "../support/assets.js";

type Query = { sql: string; params: unknown[] };

/** A pg-proxy connection that records the statements it runs and answers with `answer`. */
const createProxy = (queries: Query[] = [], answer: () => unknown[][] = () => []) =>
  drizzle(async (sql, params) => {
    queries.push({ sql, params });

    return { rows: answer() };
  });

describe("PostgresRepository.of", () => {
  it("keeps a narrowed entity and its default order", () => {
    const repository = PostgresRepository.of<typeof assets, AssetFilter, Asset>(
      createProxy(),
      assets,
      { orderBy: { createdAt: "desc" } },
    );

    expectTypeOf(repository.findMany).returns.toEqualTypeOf<Promise<Asset[]>>();
    expectTypeOf(repository.paginate).returns.toEqualTypeOf<Promise<Page<Asset>>>();
  });

  it("defaults to the row itself instead of widening it with `Entity`", () => {
    const repository = PostgresRepository.of(createProxy(), assets);

    expectTypeOf(repository.findMany).returns.toEqualTypeOf<Promise<RowEntity<typeof assets>[]>>();
    // The row already has an id, so the conditional keeps the selected type as it is.
    expectTypeOf<RowEntity<typeof assets>>().toEqualTypeOf<typeof assets.$inferSelect>();
  });

  it("pages in the default order the options declare", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(createProxy(queries), assets, {
      orderBy: { createdAt: "desc" },
    });

    await repository.paginate({ limit: 1 });

    expect(queries[0]?.sql).toContain('order by "assets"."created_at" desc, "assets"."id" desc');
  });

  it("orders by a field a request names", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(createProxy(queries), assets);

    await repository.paginate({ limit: 1, orderBy: { size: "asc" } });

    expect(queries[0]?.sql).toContain('order by "assets"."size" asc, "assets"."id" asc');
  });
});

type DocumentMetadata = {
  theme: "light" | "dark";
  profile: { name: string; tags: string[] };
  flags: string[];
};

type DocumentSettings = {
  density: "cozy" | "compact";
  notifications: boolean;
};

const documents = pgTable("documents", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  metadata: jsonb("metadata").$type<DocumentMetadata>().notNull(),
  settings: jsonb("settings").$type<DocumentSettings>(),
});

const documentMetadata: DocumentMetadata = {
  theme: "light",
  profile: { name: "Ada", tags: ["math"] },
  flags: ["draft"],
};

const documentRow = () => ["d_1", "Draft", documentMetadata, null];

const jsonDocuments = pgTable("json_documents", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  payload: json("payload").$type<DocumentMetadata>().notNull(),
});

const jsonDocumentRow = () => ["j_1", "Draft", documentMetadata];

const looseDocuments = pgTable("loose_documents", {
  id: text("id").primaryKey(),
  data: jsonb("data"),
});

const looseDocumentRow = () => ["l_1", null];

const listDocuments = pgTable("list_documents", {
  id: text("id").primaryKey(),
  items: jsonb("items").$type<string[]>().notNull(),
});

describe("PostgresRepository JSON merges", () => {
  it("accepts mergeJson on plain json columns", () => {
    const repository = PostgresRepository.of(createProxy(), jsonDocuments);

    expectTypeOf(repository.patch)
      .parameter(1)
      .toEqualTypeOf<JsonPatch<typeof jsonDocuments, RowEntity<typeof jsonDocuments>>>();

    const patchPayload = () =>
      repository.patch("j_1", { payload: mergeJson({ profile: { name: "Grace" } }) });
    // @ts-expect-error payload.theme must stay in the column union
    const patchTheme = () => repository.patch("j_1", { payload: mergeJson({ theme: "blue" }) });

    expect(patchPayload).toBeTypeOf("function");
    expect(patchTheme).toBeTypeOf("function");
  });

  it("accepts mergeJson operations in patch", () => {
    const repository = PostgresRepository.of(createProxy(), documents);

    expectTypeOf(repository.patch)
      .parameter(1)
      .toEqualTypeOf<JsonPatch<typeof documents, RowEntity<typeof documents>>>();

    const patchWrapped = () =>
      repository.patch("d_1", mergeJson({ metadata: mergeJson({ theme: "dark" }) }));
    const patchField = () =>
      repository.patch("d_1", { metadata: mergeJson({ profile: { name: "Grace" } }) });
    const patchNested = () =>
      repository.patch("d_1", {
        metadata: mergeJson({ profile: mergeJson({ name: "Grace" }) }),
      });
    // @ts-expect-error title is not a JSON column
    const patchTitle = () => repository.patch("d_1", { title: mergeJson({ nope: 1 }) });
    // @ts-expect-error metadata.theme must stay in the column union
    const patchTheme = () => repository.patch("d_1", { metadata: mergeJson({ theme: "blue" }) });

    expect(patchWrapped).toBeTypeOf("function");
    expect(patchField).toBeTypeOf("function");
    expect(patchNested).toBeTypeOf("function");
    expect(patchTitle).toBeTypeOf("function");
    expect(patchTheme).toBeTypeOf("function");
  });

  it("types replacement values in a wrapped patch and restricts field merges to objects", () => {
    const repository = PostgresRepository.of(createProxy(), documents);

    const replaceNull = () => repository.patch("d_1", mergeJson({ settings: null }));
    const listRepository = PostgresRepository.of(createProxy(), listDocuments);
    const replaceItems = () => listRepository.patch("li_1", mergeJson({ items: ["a", "b"] }));
    // @ts-expect-error arrays are replaced, not merged
    const mergeItems = () => listRepository.patch("li_1", { items: mergeJson(["a"]) });
    const replaceMetadata = () =>
      repository.patch(
        "d_1",
        mergeJson({
          metadata: { theme: "dark", profile: { name: "Ada", tags: [] }, flags: [] },
        }),
      );
    // @ts-expect-error metadata is not nullable
    const replaceNotNull = () => repository.patch("d_1", mergeJson({ metadata: null }));
    // @ts-expect-error mergeJson only wraps plain objects
    const mergeNull = () => repository.patch("d_1", { metadata: mergeJson(null) });
    // @ts-expect-error arrays are replaced, not merged
    const mergeArray = () => repository.patch("d_1", { metadata: mergeJson([]) });
    // @ts-expect-error scalar values cannot be merged into an object column
    const mergeScalar = () => repository.patch("d_1", { metadata: mergeJson("text") });

    expect(replaceNull).toBeTypeOf("function");
    expect(replaceItems).toBeTypeOf("function");
    expect(mergeItems).toBeTypeOf("function");
    expect(replaceMetadata).toBeTypeOf("function");
    expect(replaceNotNull).toBeTypeOf("function");
    expect(mergeNull).toBeTypeOf("function");
    expect(mergeArray).toBeTypeOf("function");
    expect(mergeScalar).toBeTypeOf("function");
  });

  it("generates one update setting regular columns and merging JSON columns", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [documentRow()]),
      documents,
    );

    await repository.patch(
      "d_1",
      mergeJson({ title: "Final", metadata: mergeJson({ theme: "dark" }) }),
    );

    expect(queries).toEqual([
      {
        sql:
          `update "documents" set "title" = $1, "metadata" = ` +
          `(case when jsonb_typeof("metadata") = 'object' then "metadata" else '{}'::jsonb end) ` +
          `|| $2::jsonb where "documents"."id" in ($3) ` +
          `returning "id", "title", "metadata", "settings"`,
        params: ["Final", JSON.stringify({ theme: "dark" }), "d_1"],
      },
    ]);
  });

  it("replaces a JSON field without mergeJson inside a wrapped patch", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [documentRow()]),
      documents,
    );

    await repository.patch("d_1", mergeJson({ metadata: { theme: "dark" } }));

    expect(queries).toEqual([
      {
        sql:
          `update "documents" set "metadata" = $1 ` +
          `where "documents"."id" in ($2) returning "id", "title", "metadata", "settings"`,
        params: [JSON.stringify({ theme: "dark" }), "d_1"],
      },
    ]);
  });

  it("generates a merge expression for every JSON column in the patch", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [documentRow()]),
      documents,
    );

    await repository.patch(
      "d_1",
      mergeJson({
        metadata: mergeJson({ theme: "dark" }),
        settings: mergeJson({ notifications: true }),
      }),
    );

    expect(queries).toEqual([
      {
        sql:
          `update "documents" set ` +
          `"metadata" = (case when jsonb_typeof("metadata") = 'object' then "metadata" else '{}'::jsonb end) || $1::jsonb, ` +
          `"settings" = (case when jsonb_typeof("settings") = 'object' then "settings" else '{}'::jsonb end) || $2::jsonb ` +
          `where "documents"."id" in ($3) returning "id", "title", "metadata", "settings"`,
        params: [JSON.stringify({ theme: "dark" }), JSON.stringify({ notifications: true }), "d_1"],
      },
    ]);
  });

  it("generates a nested merge expression when an explicit depth is given", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [documentRow()]),
      documents,
    );

    await repository.patch(
      "d_1",
      mergeJson(
        { title: "Final", metadata: mergeJson({ profile: { name: "Grace" } }) },
        { depth: 2 },
      ),
    );

    expect(queries).toEqual([
      {
        sql:
          `update "documents" set "title" = $1, "metadata" = ` +
          `(case when jsonb_typeof("metadata") = 'object' then "metadata" else '{}'::jsonb end) || ` +
          `jsonb_build_object($2::text, ` +
          `(case when jsonb_typeof(((case when jsonb_typeof("metadata") = 'object' then "metadata" else '{}'::jsonb end)) -> $3::text) = 'object' then ` +
          `((case when jsonb_typeof("metadata") = 'object' then "metadata" else '{}'::jsonb end)) -> $4::text else '{}'::jsonb end) || $5::jsonb) ` +
          `where "documents"."id" in ($6) returning "id", "title", "metadata", "settings"`,
        params: [
          "Final",
          "profile",
          "profile",
          "profile",
          JSON.stringify({ name: "Grace" }),
          "d_1",
        ],
      },
    ]);
  });

  it("generates a plain update when patch has no JSON merge", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [documentRow()]),
      documents,
    );

    await repository.patch("d_1", { title: "Final" });

    expect(queries).toEqual([
      {
        sql:
          `update "documents" set "title" = $1 ` +
          `where "documents"."id" in ($2) returning "id", "title", "metadata", "settings"`,
        params: ["Final", "d_1"],
      },
    ]);
  });

  it("generates a mergeJson update from a wrapped patch", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [documentRow()]),
      documents,
    );

    await repository.patch("d_1", mergeJson({ metadata: mergeJson({ theme: "dark" }) }));

    expect(queries).toEqual([
      {
        sql:
          `update "documents" set "metadata" = ` +
          `(case when jsonb_typeof("metadata") = 'object' then "metadata" else '{}'::jsonb end) || $1::jsonb ` +
          `where "documents"."id" in ($2) returning "id", "title", "metadata", "settings"`,
        params: [JSON.stringify({ theme: "dark" }), "d_1"],
      },
    ]);
  });

  it("merges each nested object wrapped in mergeJson", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [documentRow()]),
      documents,
    );

    await repository.patch(
      "d_1",
      mergeJson({ metadata: mergeJson({ profile: mergeJson({ name: "Grace" }) }) }),
    );

    expect(queries).toEqual([
      {
        sql:
          `update "documents" set "metadata" = ` +
          `(case when jsonb_typeof("metadata") = 'object' then "metadata" else '{}'::jsonb end) || ` +
          `jsonb_build_object($1::text, ` +
          `(case when jsonb_typeof(((case when jsonb_typeof("metadata") = 'object' then "metadata" else '{}'::jsonb end)) -> $2::text) = 'object' then ` +
          `((case when jsonb_typeof("metadata") = 'object' then "metadata" else '{}'::jsonb end)) -> $3::text else '{}'::jsonb end) || $4::jsonb) ` +
          `where "documents"."id" in ($5) returning "id", "title", "metadata", "settings"`,
        params: ["profile", "profile", "profile", JSON.stringify({ name: "Grace" }), "d_1"],
      },
    ]);
  });

  it("replaces a plain object parent while merging its nested mergeJson", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [documentRow()]),
      documents,
    );

    await repository.patch(
      "d_1",
      mergeJson({ metadata: { profile: mergeJson({ name: "Grace" }) } }),
    );

    expect(queries).toEqual([
      {
        sql:
          `update "documents" set "metadata" = ` +
          `jsonb_build_object($1::text, ` +
          `(case when jsonb_typeof(("metadata") -> $2::text) = 'object' then ("metadata") -> $3::text else '{}'::jsonb end) || $4::jsonb) ` +
          `where "documents"."id" in ($5) returning "id", "title", "metadata", "settings"`,
        params: ["profile", "profile", "profile", JSON.stringify({ name: "Grace" }), "d_1"],
      },
    ]);
  });

  it("uses an explicit depth on a field mergeJson", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [documentRow()]),
      documents,
    );

    await repository.patch("d_1", {
      metadata: mergeJson({ profile: { name: "Grace" } }, { depth: 2 }),
    });

    expect(queries).toEqual([
      {
        sql:
          `update "documents" set "metadata" = ` +
          `(case when jsonb_typeof("metadata") = 'object' then "metadata" else '{}'::jsonb end) || ` +
          `jsonb_build_object($1::text, ` +
          `(case when jsonb_typeof(((case when jsonb_typeof("metadata") = 'object' then "metadata" else '{}'::jsonb end)) -> $2::text) = 'object' then ` +
          `((case when jsonb_typeof("metadata") = 'object' then "metadata" else '{}'::jsonb end)) -> $3::text else '{}'::jsonb end) || $4::jsonb) ` +
          `where "documents"."id" in ($5) returning "id", "title", "metadata", "settings"`,
        params: ["profile", "profile", "profile", JSON.stringify({ name: "Grace" }), "d_1"],
      },
    ]);
  });

  it("prefers a field mergeJson depth over the outer patch depth", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [documentRow()]),
      documents,
    );

    await repository.patch(
      "d_1",
      mergeJson(
        { metadata: mergeJson({ profile: { name: "Grace" } }, { depth: 1 }) },
        { depth: 2 },
      ),
    );

    expect(queries).toEqual([
      {
        sql:
          `update "documents" set "metadata" = ` +
          `(case when jsonb_typeof("metadata") = 'object' then "metadata" else '{}'::jsonb end) || $1::jsonb ` +
          `where "documents"."id" in ($2) returning "id", "title", "metadata", "settings"`,
        params: [JSON.stringify({ profile: { name: "Grace" } }), "d_1"],
      },
    ]);
  });

  it("uses an explicit depth on the outer mergeJson", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [documentRow()]),
      documents,
    );

    await repository.patch(
      "d_1",
      mergeJson({ metadata: mergeJson({ profile: { name: "Grace" } }) }, { depth: 2 }),
    );

    expect(queries[0]?.sql).toContain("jsonb_build_object");
    expect(queries[0]?.params).toEqual([
      "profile",
      "profile",
      "profile",
      JSON.stringify({ name: "Grace" }),
      "d_1",
    ]);
  });

  it("treats mergeJsonDeep as mergeJson with an infinite depth", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [documentRow()]),
      documents,
    );

    await repository.patch(
      "d_1",
      mergeJson({ metadata: mergeJsonDeep({ profile: { name: "Grace" } }) }),
    );
    await repository.patch(
      "d_1",
      mergeJson(
        { metadata: mergeJson({ profile: { name: "Grace" } }) },
        { depth: Number.POSITIVE_INFINITY },
      ),
    );

    expect(queries[0]).toEqual(queries[1]);
  });

  it("merges a plain json column through patch with mergeJson", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [jsonDocumentRow()]),
      jsonDocuments,
    );

    await repository.patch("j_1", mergeJson({ payload: mergeJson({ theme: "dark" }) }));

    expect(queries).toEqual([
      {
        sql:
          `update "json_documents" set "payload" = ` +
          `((case when jsonb_typeof(("payload")::jsonb) = 'object' then ("payload")::jsonb else '{}'::jsonb end) || $1::jsonb)::json ` +
          `where "json_documents"."id" in ($2) returning "id", "title", "payload"`,
        params: [JSON.stringify({ theme: "dark" }), "j_1"],
      },
    ]);
  });

  it("rejects mergeJson on a column that is not JSON", async () => {
    const repository = PostgresRepository.of(createProxy(), documents);

    await expect(
      repository.patch("d_1", {
        title: mergeJson({ nope: 1 }),
      } as unknown as JsonPatch<typeof documents, RowEntity<typeof documents>>),
    ).rejects.toThrow(TypeError);
  });

  it("generates a json merge through a jsonb cast", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [jsonDocumentRow()]),
      jsonDocuments,
    );

    await repository.patch("j_1", { payload: mergeJson({ theme: "dark" }) });

    expect(queries).toEqual([
      {
        sql:
          `update "json_documents" set "payload" = ` +
          `((case when jsonb_typeof(("payload")::jsonb) = 'object' then ("payload")::jsonb else '{}'::jsonb end) || $1::jsonb)::json ` +
          `where "json_documents"."id" in ($2) returning "id", "title", "payload"`,
        params: [JSON.stringify({ theme: "dark" }), "j_1"],
      },
    ]);
  });

  it("generates an update setting regular columns and merging a plain json column", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [jsonDocumentRow()]),
      jsonDocuments,
    );

    await repository.patch(
      "j_1",
      mergeJson({ title: "Final", payload: mergeJson({ theme: "dark" }) }),
    );

    expect(queries).toEqual([
      {
        sql:
          `update "json_documents" set "title" = $1, "payload" = ` +
          `((case when jsonb_typeof(("payload")::jsonb) = 'object' then ("payload")::jsonb else '{}'::jsonb end) || $2::jsonb)::json ` +
          `where "json_documents"."id" in ($3) returning "id", "title", "payload"`,
        params: ["Final", JSON.stringify({ theme: "dark" }), "j_1"],
      },
    ]);
  });

  it("omits undefined fields and properties from a mergeJson patch", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [documentRow()]),
      documents,
    );

    await repository.patch(
      "d_1",
      mergeJson({
        title: undefined,
        metadata: mergeJson({ flags: ["reviewed"], theme: undefined }),
      }),
    );

    expect(queries).toEqual([
      {
        sql:
          `update "documents" set "metadata" = ` +
          `(case when jsonb_typeof("metadata") = 'object' then "metadata" else '{}'::jsonb end) || $1::jsonb ` +
          `where "documents"."id" in ($2) returning "id", "title", "metadata", "settings"`,
        params: [JSON.stringify({ flags: ["reviewed"] }), "d_1"],
      },
    ]);
  });

  it("rejects a mergeJson patch whose fields are all undefined", async () => {
    const repository = PostgresRepository.of(createProxy(), documents);

    await expect(
      repository.patch("d_1", mergeJson({ title: undefined, metadata: undefined })),
    ).rejects.toThrow(TypeError);
  });

  it("serializes nulls, arrays and primitive values in a JSON merge", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [looseDocumentRow()]),
      looseDocuments,
    );
    const data = {
      nil: null,
      list: [1, "two", false, null],
      text: "value",
      count: 0,
      enabled: false,
    };

    await repository.patch("l_1", mergeJson({ data: mergeJson(data) }));

    expect(queries).toEqual([
      {
        sql:
          `update "loose_documents" set "data" = ` +
          `(case when jsonb_typeof("data") = 'object' then "data" else '{}'::jsonb end) || $1::jsonb ` +
          `where "loose_documents"."id" in ($2) returning "id", "data"`,
        params: [JSON.stringify(data), "l_1"],
      },
    ]);
  });

  it("drops undefined properties from nested JSON objects", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [looseDocumentRow()]),
      looseDocuments,
    );

    await repository.patch(
      "l_1",
      mergeJson({ data: mergeJson({ nested: { keep: undefined, value: 1 } }) }),
    );

    expect(queries[0]?.params[0]).toBe(JSON.stringify({ nested: { value: 1 } }));
  });

  test.for([
    ["an empty object", {}],
    ["only undefined properties", { keep: undefined }],
  ] as const)("writes no JSON parameter for a merge with %s", async ([, data]) => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [looseDocumentRow()]),
      looseDocuments,
    );

    await repository.patch("l_1", mergeJson({ data: mergeJson(data) }));

    expect(queries).toEqual([
      {
        sql:
          `update "loose_documents" set "data" = ` +
          `(case when jsonb_typeof("data") = 'object' then "data" else '{}'::jsonb end) ` +
          `where "loose_documents"."id" in ($1) returning "id", "data"`,
        params: ["l_1"],
      },
    ]);
  });

  test.for([
    ["in a top-level array", [mergeJson({ a: 1 })]],
    ["in a nested array", { list: [mergeJson({ a: 1 })] }],
    ["below an array element", { list: [{ nested: mergeJson({ a: 1 }) }] }],
  ] as const)("rejects mergeJson %s", async ([, data]) => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [looseDocumentRow()]),
      looseDocuments,
    );

    await expect(repository.patch("l_1", { data })).rejects.toThrow(
      "JSON patch cannot contain mergeJson inside an array",
    );
    expect(queries).toEqual([]);
  });

  it("replaces a JSON field with null, an array or a scalar in a wrapped patch", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [looseDocumentRow()]),
      looseDocuments,
    );
    const sql = `update "loose_documents" set "data" = $1 where "loose_documents"."id" in ($2) returning "id", "data"`;

    await repository.patch("l_1", mergeJson({ data: null }));
    await repository.patch("l_1", mergeJson({ data: ["a", "b"] }));
    await repository.patch("l_1", mergeJson({ data: "text" }));
    await repository.patch("l_1", mergeJson({ data: 42 }));

    expect(queries).toEqual([
      { sql, params: [null, "l_1"] },
      { sql, params: [JSON.stringify(["a", "b"]), "l_1"] },
      { sql, params: [JSON.stringify("text"), "l_1"] },
      { sql, params: [JSON.stringify(42), "l_1"] },
    ]);
  });

  test.for([
    ["null", null],
    ["an array", []],
    ["a string", "text"],
    ["a number", 42],
    ["a boolean", true],
    ["undefined", undefined],
  ] as const)("rejects mergeJson wrapping %s on a field", async ([, value]) => {
    const repository = PostgresRepository.of(createProxy(), documents);

    await expect(
      repository.patch("d_1", {
        metadata: mergeJson(value),
      } as unknown as JsonPatch<typeof documents, RowEntity<typeof documents>>),
    ).rejects.toThrow(TypeError);
  });

  test.for([
    ["null", null],
    ["an array", []],
    ["a string", "text"],
    ["a number", 42],
    ["a boolean", true],
    ["undefined", undefined],
  ] as const)("rejects mergeJson wrapping %s as a whole patch", async ([, value]) => {
    const repository = PostgresRepository.of(createProxy(), documents);

    await expect(
      repository.patch(
        "d_1",
        mergeJson(value) as unknown as JsonPatch<typeof documents, RowEntity<typeof documents>>,
      ),
    ).rejects.toThrow(TypeError);
  });

  it("rejects JSON values that cannot be serialized", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [looseDocumentRow()]),
      looseDocuments,
    );
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await expect(
      repository.patch("l_1", mergeJson({ data: mergeJson({ count: 1n }) })),
    ).rejects.toThrow("JSON patch value is not JSON serializable");
    await expect(repository.patch("l_1", mergeJson({ data: mergeJson(circular) }))).rejects.toThrow(
      "JSON patch value is not JSON serializable",
    );
    expect(queries).toEqual([]);
  });

  it("rejects a JSON patch value that is not an object", async () => {
    const repository = PostgresRepository.of(createProxy(), documents);

    await expect(
      repository.patch("d_1", {
        metadata: mergeJson("nope"),
      } as unknown as JsonPatch<typeof documents, RowEntity<typeof documents>>),
    ).rejects.toThrow(TypeError);
  });

  it("rejects circular objects nested inside a non-root JSON field", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries, () => [looseDocumentRow()]),
      looseDocuments,
    );
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await expect(
      repository.patch("l_1", { data: { circular, nested: mergeJson({ a: 1 }) } }),
    ).rejects.toThrow("JSON patch value is not JSON serializable");
    expect(queries).toEqual([]);
  });

  it("rejects an unknown patch property", async () => {
    const repository = PostgresRepository.of(createProxy(), documents);

    await expect(
      repository.patch(
        "d_1",
        mergeJson({ nope: 1 }) as unknown as JsonPatch<
          typeof documents,
          RowEntity<typeof documents>
        >,
      ),
    ).rejects.toThrow(TypeError);
  });

  test.for([
    ["zero", 0],
    ["negative", -1],
    ["fractional", 1.5],
    ["NaN", Number.NaN],
    ["negative infinity", Number.NEGATIVE_INFINITY],
  ] as const)("rejects a mergeJson depth of %s", async ([, depth]) => {
    const repository = PostgresRepository.of(createProxy(), documents);

    await expect(
      repository.patch("d_1", mergeJson({ metadata: mergeJson({ theme: "dark" }) }, { depth })),
    ).rejects.toThrow(RangeError);
  });

  test.for([
    ["zero", 0],
    ["negative", -1],
    ["fractional", 1.5],
  ] as const)("rejects a field mergeJson depth of %s", async ([, depth]) => {
    const repository = PostgresRepository.of(createProxy(), documents);

    await expect(
      repository.patch("d_1", { metadata: mergeJson({ theme: "dark" }, { depth }) }),
    ).rejects.toThrow(RangeError);
  });

  it("rejects a patch that names no column", async () => {
    const repository = PostgresRepository.of(createProxy(), documents);

    await expect(repository.patch("d_1", mergeJson({}))).rejects.toThrow(TypeError);
    await expect(repository.patch("d_1", {})).rejects.toThrow(TypeError);
  });
});
