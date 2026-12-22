import { PGlite } from "@electric-sql/pglite";
import { SpindleErrorCode } from "@softzweig/spindle-core/result";
import { json, jsonb, pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type Asset,
  describeRepositoryContract,
} from "../../../core/test/contract/repository.contract.js";
import { and, between, eq, gt, ilike, like, lt, or } from "../../src/filter.js";
import { mergeJson } from "../../src/pg-core/json.js";
import { PostgresRepository } from "../../src/pg-core/repositories.js";
import { type CreatedAtCursor, pagingByCreatedAt } from "../../src/repository.js";
import { type AssetFilter, type AssetSizeFilter, assets, assetsDdl } from "../support/assets.js";

/** The shared repository contract, against PGlite. */
describeRepositoryContract("pg-core", async () => {
  const client = new PGlite();
  const db = drizzle(client);

  await client.exec(assetsDdl);

  return {
    assets: PostgresRepository.of(db, assets),
    assetsBySize: PostgresRepository.of<typeof assets, AssetSizeFilter>(db, assets),
    assetsNewest: new PostgresRepository<typeof assets, Asset, AssetFilter, CreatedAtCursor<Asset>>(
      db,
      assets,
      pagingByCreatedAt(assets),
    ),
    reset: async () => {
      await client.exec('delete from "assets"');
    },
    close: () => client.close(),
  };
});

describe("pg-core filter conditions", () => {
  const client = new PGlite();
  const repository = PostgresRepository.of(drizzle(client), assets);

  beforeAll(async () => {
    await client.exec(assetsDdl);
    await repository.insert({
      id: "a_1",
      key: "assets/A.PNG",
      size: 42,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    await repository.insert({
      id: "a_2",
      key: "assets/b.png",
      size: 7,
      createdAt: new Date("2026-01-02T00:00:00.000Z"),
    });
  });

  afterAll(async () => {
    await client.close();
  });

  it("matches a pattern case insensitively with ilike", async () => {
    await expect(repository.findMany({ key: ilike("%.png") })).resolves.toHaveLength(2);
  });

  it("matches a range with between", async () => {
    const found = await repository.findMany({ size: between(10, 100) });

    expect(found.map((asset) => asset.id)).toEqual(["a_1"]);
  });

  it("matches composed alternatives on one column", async () => {
    const found = await repository.findMany({ key: or(ilike("%.png"), like("%.jpg")) });

    expect(found.map((asset) => asset.id).sort()).toEqual(["a_1", "a_2"]);
  });

  it("nests composed requirements inside alternatives", async () => {
    const found = await repository.findMany({ size: or(and(gt(10), lt(50)), eq(7)) });

    expect(found.map((asset) => asset.id).sort()).toEqual(["a_1", "a_2"]);
  });
});

/** A table whose id and timestamp come from the database, not the caller. */
const notes = pgTable("notes", {
  id: serial("id").primaryKey(),
  body: text("body").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

describe("pg-core insert defaults", () => {
  const client = new PGlite();
  const repository = PostgresRepository.of(drizzle(client), notes);

  beforeAll(async () => {
    await client.exec(
      'create table "notes" ("id" serial primary key, "body" text not null, "created_at" timestamp not null default now())',
    );
  });

  afterAll(async () => {
    await client.close();
  });

  it("inserts a row the database fills and returns the filled entity", async () => {
    const created = await repository.insert({ body: "hello" });

    expect(created.body).toBe("hello");
    expect(created.id).toBeTypeOf("number");
    expect(created.createdAt).toBeInstanceOf(Date);
  });
});

type DocumentMetadata = {
  theme: "light" | "dark";
  profile: { name: string; tags: string[] };
  layout: { panel: { open: boolean; size: number } };
  flags: string[];
};

type DocumentSettings = {
  density: "cozy" | "compact";
  notifications: boolean;
};

/** A table with typed json and jsonb columns. */
const documents = pgTable("documents", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  metadata: jsonb("metadata").$type<DocumentMetadata>().notNull(),
  settings: jsonb("settings").$type<DocumentSettings>(),
  payload: json("payload").$type<DocumentMetadata>(),
  extra: jsonb("extra"),
});

const documentsDdl =
  'create table "documents" ("id" text primary key, "title" text not null, "metadata" jsonb not null, "settings" jsonb, "payload" json, "extra" jsonb)';

describe("pg-core JSON merges", () => {
  const client = new PGlite();
  const repository = PostgresRepository.of(drizzle(client), documents);

  const metadata = (): DocumentMetadata => ({
    theme: "light",
    profile: { name: "Ada", tags: ["math"] },
    layout: { panel: { open: true, size: 2 } },
    flags: ["draft"],
  });

  const seedDocument = async () =>
    repository.insert({
      id: "d_1",
      title: "Draft",
      metadata: metadata(),
      settings: { density: "cozy", notifications: false },
      payload: metadata(),
    });

  beforeAll(async () => {
    await client.exec(documentsDdl);
  });

  afterAll(async () => {
    await client.close();
  });

  beforeEach(async () => {
    await client.exec('delete from "documents"');
    await seedDocument();
  });

  it("merges JSON columns through mergeJson in patch", async () => {
    const updated = await repository.patch(
      "d_1",
      mergeJson({ metadata: mergeJson({ theme: "dark" }) }),
    );

    expect(updated.metadata).toEqual({ ...metadata(), theme: "dark" });
    expect(updated.title).toBe("Draft");
    await expect(repository.findById("d_1")).resolves.toEqual(updated);
  });

  it("sets regular columns and merges JSON columns through mergeJson", async () => {
    const updated = await repository.patch(
      "d_1",
      mergeJson({ title: "Final", metadata: mergeJson({ flags: ["reviewed"] }) }),
    );

    expect(updated.title).toBe("Final");
    expect(updated.metadata).toEqual({ ...metadata(), flags: ["reviewed"] });
  });

  it("merges each nested object wrapped in mergeJson", async () => {
    const updated = await repository.patch(
      "d_1",
      mergeJson({ metadata: mergeJson({ profile: mergeJson({ name: "Grace" }) }) }),
    );

    expect(updated.metadata.profile).toEqual({ name: "Grace", tags: ["math"] });
  });

  it("replaces a plain object parent while merging its nested mergeJson", async () => {
    await repository.patch("d_1", {
      extra: {
        layout: { panel: { open: true } },
        profile: { name: "Ada", shortcuts: { save: ["S"], "new.event": ["Ctrl+N"] } },
      },
    });

    const updated = await repository.patch("d_1", {
      extra: mergeJson({
        profile: {
          shortcuts: mergeJson({ "new.event": ["N"] }),
        },
      }),
    });

    expect(updated.extra).toEqual({
      layout: { panel: { open: true } },
      profile: { shortcuts: { save: ["S"], "new.event": ["N"] } },
    });
  });

  it("replaces and merges nested objects at arbitrary depth", async () => {
    await repository.patch("d_1", {
      extra: {
        theme: "light",
        profile: {
          name: "Ada",
          shortcuts: {
            save: ["S"],
            global: {
              open: ["O"],
              "new.event": { default: ["Ctrl+N"] },
            },
          },
        },
      },
    });

    const updated = await repository.patch("d_1", {
      extra: mergeJson({
        profile: {
          shortcuts: mergeJson({
            global: {
              "new.event": mergeJson({ scoped: ["N"] }),
            },
          }),
        },
      }),
    });

    expect(updated.extra).toEqual({
      theme: "light",
      profile: {
        shortcuts: {
          save: ["S"],
          global: {
            "new.event": {
              default: ["Ctrl+N"],
              scoped: ["N"],
            },
          },
        },
      },
    });
  });

  it("uses an explicit depth on the outer mergeJson", async () => {
    const updated = await repository.patch(
      "d_1",
      mergeJson({ metadata: mergeJson({ profile: { name: "Grace" } }) }, { depth: 2 }),
    );

    expect(updated.metadata.profile).toEqual({ name: "Grace", tags: ["math"] });
  });

  it("merges a plain json column through mergeJson in patch", async () => {
    const updated = await repository.patch("d_1", {
      payload: mergeJson({ theme: "dark" }),
    });

    expect(updated.payload).toEqual({ ...metadata(), theme: "dark" });
  });

  it("still replaces a JSON column when patch has no mergeJson", async () => {
    const replacement = {
      theme: "dark" as const,
      profile: { name: "Grace", tags: ["art"] },
      layout: { panel: { open: false, size: 1 } },
      flags: ["final"],
    };
    const updated = await repository.patch("d_1", { metadata: replacement });

    expect(updated.metadata).toEqual(replacement);
  });

  it("replaces a JSON field not wrapped in mergeJson inside a wrapped patch", async () => {
    const replacement = { theme: "dark" as const };
    const updated = await repository.patch("d_1", mergeJson({ metadata: replacement }));

    expect(updated.metadata).toEqual(replacement);
  });

  it("replaces a nested object when the depth is shallow", async () => {
    const updated = await repository.patch(
      "d_1",
      mergeJson({ metadata: mergeJson({ profile: { name: "Ada" } }) }),
    );

    expect(updated.metadata.profile).toEqual({ name: "Ada" });
    expect(updated.metadata.flags).toEqual(["draft"]);
  });

  it("merges nested objects when the depth is raised", async () => {
    const updated = await repository.patch(
      "d_1",
      mergeJson({ metadata: mergeJson({ profile: { name: "Grace" } }) }, { depth: 2 }),
    );

    expect(updated.metadata.profile).toEqual({ name: "Grace", tags: ["math"] });
  });

  it("merges several nested levels when the depth allows", async () => {
    const updated = await repository.patch(
      "d_1",
      mergeJson({ metadata: mergeJson({ layout: { panel: { size: 3 } } }) }, { depth: 3 }),
    );

    expect(updated.metadata.layout).toEqual({ panel: { open: true, size: 3 } });
  });

  it("recurses as deep as the patch goes with an Infinity depth", async () => {
    const updated = await repository.patch(
      "d_1",
      mergeJson(
        { metadata: mergeJson({ layout: { panel: { size: 3 } } }) },
        { depth: Number.POSITIVE_INFINITY },
      ),
    );

    expect(updated.metadata.layout).toEqual({ panel: { open: true, size: 3 } });
  });

  it("merges sibling nested objects at the same depth", async () => {
    const updated = await repository.patch(
      "d_1",
      mergeJson(
        {
          metadata: mergeJson({
            profile: { name: "Grace" },
            layout: { panel: { size: 3 } },
          }),
        },
        { depth: 3 },
      ),
    );

    expect(updated.metadata.profile).toEqual({ name: "Grace", tags: ["math"] });
    expect(updated.metadata.layout).toEqual({ panel: { open: true, size: 3 } });
  });

  it("creates missing nested objects during a deep merge", async () => {
    await repository.patch("d_1", { extra: { layout: { panel: { open: true } } } });
    const updated = await repository.patch(
      "d_1",
      mergeJson({ extra: mergeJson({ layout: { sidebar: { open: true } } }) }, { depth: 3 }),
    );

    expect(updated.extra).toEqual({
      layout: { panel: { open: true }, sidebar: { open: true } },
    });
  });

  it("treats a null column value as an empty object", async () => {
    await repository.patch("d_1", { settings: null });

    const updated = await repository.patch(
      "d_1",
      mergeJson({ settings: mergeJson({ notifications: true }) }),
    );

    expect(updated.settings).toEqual({ notifications: true });
  });

  it("merges a plain json column and keeps the rest of its keys", async () => {
    const updated = await repository.patch(
      "d_1",
      mergeJson({ payload: mergeJson({ theme: "dark" }) }),
    );

    expect(updated.payload).toEqual({ ...metadata(), theme: "dark" });
  });

  it("merges nested objects in a plain json column to the given depth", async () => {
    const updated = await repository.patch(
      "d_1",
      mergeJson({ payload: mergeJson({ profile: { name: "Grace" } }) }, { depth: 2 }),
    );

    expect(updated.payload?.profile).toEqual({ name: "Grace", tags: ["math"] });
  });

  it("treats a null plain json column as an empty object", async () => {
    await repository.patch("d_1", { payload: null });

    const updated = await repository.patch(
      "d_1",
      mergeJson({ payload: mergeJson({ theme: "dark" }) }),
    );

    expect(updated.payload).toEqual({ theme: "dark" });
  });

  it("sets regular columns and merges a plain json column together", async () => {
    const updated = await repository.patch(
      "d_1",
      mergeJson({ title: "Final", payload: mergeJson({ flags: ["reviewed"] }) }),
    );

    expect(updated.title).toBe("Final");
    expect(updated.payload).toEqual({ ...metadata(), flags: ["reviewed"] });
  });

  it("merges several jsonb columns in one statement", async () => {
    const updated = await repository.patch(
      "d_1",
      mergeJson({
        metadata: mergeJson({ theme: "dark" }),
        settings: mergeJson({ notifications: true }),
      }),
    );

    expect(updated.metadata.theme).toBe("dark");
    expect(updated.settings).toEqual({ density: "cozy", notifications: true });
  });

  it("merges JSON through patchWhere for every matching row", async () => {
    for (const id of ["d_2", "d_3"]) {
      await repository.insert({ id, title: "Bulk", metadata: metadata() });
    }

    const updated = await repository.patchWhere(
      { title: "Bulk" },
      mergeJson({ metadata: mergeJson({ theme: "dark" }) }),
    );

    expect(updated.map((row) => row.id).sort()).toEqual(["d_2", "d_3"]);
    expect(updated.every((row) => row.metadata.theme === "dark")).toBe(true);
  });

  it("returns no rows for an empty patchWhere filter", async () => {
    await expect(
      repository.patchWhere({}, mergeJson({ metadata: mergeJson({ theme: "dark" }) })),
    ).resolves.toEqual([]);
  });

  it("keeps both of two concurrent patches", async () => {
    await Promise.all([
      repository.patch("d_1", mergeJson({ metadata: mergeJson({ theme: "dark" }) })),
      repository.patch("d_1", mergeJson({ metadata: mergeJson({ flags: ["reviewed"] }) })),
    ]);

    const stored = await repository.findById("d_1");

    expect(stored?.metadata).toEqual({ ...metadata(), theme: "dark", flags: ["reviewed"] });
  });

  it.for([
    { writers: 2, attempts: 5 },
    { writers: 4, attempts: 3 },
    { writers: 8, attempts: 2 },
  ])(
    "keeps $writers concurrent merges into a cold JSON column over $attempts attempts",
    async ({ writers, attempts }) => {
      for (let attempt = 0; attempt < attempts; attempt++) {
        await repository.patch("d_1", { extra: null });

        await Promise.all(
          Array.from({ length: writers }, (_, index) =>
            repository.patch(
              "d_1",
              mergeJson({ extra: mergeJson({ [`attempt_${attempt}_${index}`]: index }) }),
            ),
          ),
        );

        const stored = await repository.findById("d_1");
        const expected = Object.fromEntries(
          Array.from({ length: writers }, (_, index): [string, number] => [
            `attempt_${attempt}_${index}`,
            index,
          ]),
        );

        expect(stored?.extra).toEqual(expected);
      }
    },
  );

  it.for([
    { writers: 2, rounds: 5 },
    { writers: 4, rounds: 3 },
    { writers: 8, rounds: 2 },
  ])(
    "keeps $writers concurrent deep merges into a warm JSON column over $rounds rounds",
    async ({ writers, rounds }) => {
      await repository.patch("d_1", {
        extra: { keep: true, nested: { open: true } },
      });

      for (let round = 0; round < rounds; round++) {
        await Promise.all(
          Array.from({ length: writers }, (_, index) =>
            repository.patch(
              "d_1",
              mergeJson({
                extra: mergeJson({
                  nested: mergeJson({ [`round_${round}_${index}`]: index }),
                }),
              }),
            ),
          ),
        );
      }

      const stored = await repository.findById("d_1");
      const nested = Object.fromEntries(
        Array.from({ length: rounds }, (_, round) =>
          Array.from({ length: writers }, (_, index): [string, number] => [
            `round_${round}_${index}`,
            index,
          ]),
        ).flat(),
      );

      expect(stored?.extra).toEqual({ keep: true, nested: { open: true, ...nested } });
    },
  );

  it("rolls a JSON merge back with its transaction", async () => {
    await expect(
      repository.transaction(async (context) => {
        await repository
          .withContext(context)
          .patch("d_1", mergeJson({ metadata: mergeJson({ theme: "dark" }) }));
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");

    const stored = await repository.findById("d_1");
    expect(stored?.metadata).toEqual(metadata());
  });

  it("reports an unknown id as not found", async () => {
    await expect(
      repository.patch("missing", mergeJson({ metadata: mergeJson({ theme: "dark" }) })),
    ).rejects.toMatchObject({
      name: "RepositoryError",
      code: SpindleErrorCode.NOT_FOUND,
      details: { id: "missing" },
    });
  });

  describe("value handling", () => {
    it("merges into a JSON null column value", async () => {
      await client.exec(`update "documents" set "settings" = 'null'::jsonb where "id" = 'd_1'`);

      const updated = await repository.patch(
        "d_1",
        mergeJson({ settings: mergeJson({ notifications: true }) }),
      );

      expect(updated.settings).toEqual({ notifications: true });
    });

    it("merges over non-object current column values", async () => {
      await repository.patch("d_1", { extra: "scalar" });
      const fromScalar = await repository.patch("d_1", mergeJson({ extra: mergeJson({ a: 1 }) }));
      expect(fromScalar.extra).toEqual({ a: 1 });

      await repository.patch("d_1", { extra: ["a", "b"] });
      const fromArray = await repository.patch("d_1", mergeJson({ extra: mergeJson({ b: 2 }) }));
      expect(fromArray.extra).toEqual({ b: 2 });

      await client.exec(`update "documents" set "extra" = 'null'::jsonb where "id" = 'd_1'`);
      const fromJsonNull = await repository.patch("d_1", mergeJson({ extra: mergeJson({ c: 3 }) }));
      expect(fromJsonNull.extra).toEqual({ c: 3 });
    });

    it("replaces arrays, scalars and nulls inside JSON objects", async () => {
      await repository.patch("d_1", {
        extra: {
          text: "old",
          count: 1,
          enabled: true,
          note: "keep",
          tags: ["a", "b"],
          nested: { values: [1, 2], keep: true },
        },
      });

      const updated = await repository.patch(
        "d_1",
        mergeJson(
          {
            extra: mergeJson({
              text: "new",
              count: 0,
              enabled: false,
              note: null,
              tags: ["c"],
              nested: { values: [3] },
            }),
          },
          { depth: 2 },
        ),
      );

      expect(updated.extra).toEqual({
        text: "new",
        count: 0,
        enabled: false,
        note: null,
        tags: ["c"],
        nested: { values: [3], keep: true },
      });
    });

    it("ignores undefined patch fields and nested properties", async () => {
      await repository.patch("d_1", {
        extra: { a: 1, b: 2, nested: { a: 1, b: 2 } },
      });

      const updated = await repository.patch(
        "d_1",
        mergeJson(
          {
            title: undefined,
            extra: mergeJson({ a: 9, b: undefined, nested: { a: 9, b: undefined } }),
          },
          { depth: 2 },
        ),
      );

      expect(updated.title).toBe("Draft");
      expect(updated.extra).toEqual({ a: 9, b: 2, nested: { a: 9, b: 2 } });
    });

    it("replaces a nullable JSON column with null in a wrapped patch", async () => {
      const updated = await repository.patch("d_1", mergeJson({ settings: null }));

      expect(updated.settings).toBeNull();
    });

    it("replaces JSON fields with null, arrays and scalars in a wrapped patch", async () => {
      const nil = await repository.patch("d_1", mergeJson({ extra: null }));
      expect(nil.extra).toBeNull();

      const array = await repository.patch("d_1", mergeJson({ extra: ["a", "b"] }));
      expect(array.extra).toEqual(["a", "b"]);

      const scalar = await repository.patch("d_1", mergeJson({ extra: "text" }));
      expect(scalar.extra).toBe("text");

      const number = await repository.patch("d_1", mergeJson({ extra: 42 }));
      expect(number.extra).toBe(42);

      const bool = await repository.patch("d_1", mergeJson({ extra: false }));
      expect(bool.extra).toBe(false);
    });

    it("merges object patches over nested null, array and scalar values", async () => {
      await repository.patch("d_1", {
        extra: { fromNull: null, fromArray: [1, 2], fromScalar: "text" },
      });

      const updated = await repository.patch(
        "d_1",
        mergeJson(
          {
            extra: mergeJson({
              fromNull: { a: 1 },
              fromArray: { b: 2 },
              fromScalar: { c: 3 },
            }),
          },
          { depth: 2 },
        ),
      );

      expect(updated.extra).toEqual({
        fromNull: { a: 1 },
        fromArray: { b: 2 },
        fromScalar: { c: 3 },
      });
    });

    it("serializes arrays containing undefined as JSON null", async () => {
      const updated = await repository.patch(
        "d_1",
        mergeJson({ extra: mergeJson({ list: [1, undefined, "x"] }) }),
      );

      expect(updated.extra).toEqual({ list: [1, null, "x"] });
    });

    it("rejects mergeJson markers nested inside arrays", async () => {
      await expect(
        repository.patch("d_1", mergeJson({ extra: { list: [mergeJson({ a: 1 })] } })),
      ).rejects.toThrow("JSON patch cannot contain mergeJson inside an array");

      const stored = await repository.findById("d_1");
      expect(stored?.extra).toBeNull();
    });

    it("serializes non-finite numbers as JSON null", async () => {
      const updated = await repository.patch(
        "d_1",
        mergeJson({ extra: mergeJson({ nan: Number.NaN, infinite: Number.POSITIVE_INFINITY }) }),
      );

      expect(updated.extra).toEqual({ nan: null, infinite: null });
    });

    it("rejects non-object mergeJson values on a JSON field", async () => {
      await expect(repository.patch("d_1", { extra: mergeJson(["a", "b"]) })).rejects.toThrow(
        TypeError,
      );
      await expect(repository.patch("d_1", { extra: mergeJson(null) })).rejects.toThrow(TypeError);
      await expect(repository.patch("d_1", { extra: mergeJson(undefined) })).rejects.toThrow(
        TypeError,
      );
    });
  });
});
