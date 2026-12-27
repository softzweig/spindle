import {
  type EntityFilter,
  type OrderBy,
  SpindlePaginationError,
} from "@softzweig/spindle-core/repository";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type Asset,
  type AssetFilter,
  newAsset,
} from "../../core/test/contract/repository.contract.js";
import { MemoryRepository } from "../src/repository.js";
import { MemoryStore } from "../src/store.js";

/**
 * What only the in-memory repository does: rows kept per store, snapshots per transaction,
 * and ordering across the fields of a row. Everything it shares with the SQL adapters is
 * covered by `repository.contract.test.ts`.
 */
describe("MemoryRepository", () => {
  let assets: MemoryRepository<Asset, AssetFilter>;

  beforeEach(() => {
    assets = MemoryRepository.byId<Asset, AssetFilter>();
  });

  const givenAsset = async (overrides: Partial<Asset> = {}) => {
    const asset = newAsset(overrides);
    await assets.insert(asset);

    return asset;
  };

  describe("reads", () => {
    it("returns the rows of an empty filter in insertion order", async () => {
      const rows = [await givenAsset(), await givenAsset()];

      await expect(assets.findMany({})).resolves.toEqual(rows);
    });

    it("matches a date by its value rather than its identity", async () => {
      const createdAt = new Date("2026-01-01T00:00:00.000Z");
      const asset = await givenAsset({ createdAt });

      await expect(assets.findMany({ createdAt: new Date(createdAt.getTime()) })).resolves.toEqual([
        asset,
      ]);
    });
  });

  describe("filters", () => {
    type Document = { readonly id: string; readonly meta: { readonly tags: readonly string[] } };

    it("matches a nested object by its structure", async () => {
      const documents = MemoryRepository.byId<Document, EntityFilter<Document>>();
      const document = await documents.insert({ id: "a", meta: { tags: ["one", "two"] } });
      await documents.insert({ id: "b", meta: { tags: ["two"] } });

      await expect(documents.findMany({ meta: { tags: ["one", "two"] } })).resolves.toEqual([
        document,
      ]);
      await expect(documents.findMany({ meta: { tags: ["one"] } })).resolves.toEqual([]);
    });

    it("matches any equal value in an array filter", async () => {
      const shared = new Date("2026-01-01T00:00:00.000Z");
      const asset = await givenAsset({ createdAt: shared });

      const found = await assets.findMany({
        createdAt: [new Date("2025-01-01T00:00:00.000Z"), new Date(shared.getTime())],
      });

      expect(found).toEqual([asset]);
    });
  });

  describe("writes", () => {
    it("generates an id when the caller does not supply one", async () => {
      const inserted = await assets.insert({
        key: "a.png",
        size: 42,
        note: null,
        createdAt: new Date(),
      });

      expect(inserted.id).toEqual(expect.any(String));
      await expect(assets.findById(inserted.id)).resolves.toEqual(inserted);
    });

    it("keeps its own copy of an inserted entity", async () => {
      const asset = newAsset();
      await assets.insert(asset);

      const mutated = { ...asset, key: "changed.png" };

      await expect(assets.findById(asset.id)).resolves.toEqual(asset);
      expect(mutated.key).toBe("changed.png");
    });
  });

  describe("transactions", () => {
    it("rolls patches and deletes back too", async () => {
      const asset = await givenAsset({ size: 10 });
      const removed = await givenAsset();

      await expect(
        assets.transaction(async (context) => {
          await assets.withContext(context).patch(asset.id, { size: 64 });
          await assets.withContext(context).delete([removed.id]);
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");

      await expect(assets.findById(asset.id)).resolves.toEqual(asset);
      await expect(assets.findById(removed.id)).resolves.toEqual(removed);
    });

    it("shares rows and rollbacks between repositories on the same store", async () => {
      const store = new MemoryStore<Asset>();
      const writer = MemoryRepository.byId<Asset, AssetFilter>(store);
      const reader = MemoryRepository.byId<Asset, AssetFilter>(store);
      const asset = newAsset();

      await expect(
        writer.transaction(async (context) => {
          await writer.withContext(context).insert(asset);

          await expect(reader.findById(asset.id)).resolves.toEqual(asset);

          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");

      await expect(reader.findById(asset.id)).resolves.toBeNull();
    });

    it("keeps repositories on separate stores independent", async () => {
      const other = MemoryRepository.byId<Asset, AssetFilter>();
      const asset = await givenAsset();

      await expect(other.findMany({})).resolves.toEqual([]);
      await expect(other.findById(asset.id)).resolves.toBeNull();
    });
  });

  describe("paginate", () => {
    it("walks the largest first when a request orders by size", async () => {
      const small = await givenAsset({ key: "small.png", size: 10 });
      const large = await givenAsset({ key: "large.png", size: 30 });
      const medium = await givenAsset({ key: "medium.png", size: 20 });

      const first = await assets.paginate({ limit: 1, orderBy: { size: "desc" } });
      const second = await assets.paginate({
        limit: 1,
        orderBy: { size: "desc" },
        cursor: first.nextCursor ?? undefined,
      });
      const third = await assets.paginate({
        limit: 1,
        orderBy: { size: "desc" },
        cursor: second.nextCursor ?? undefined,
      });

      expect(first.items).toEqual([large]);
      expect(first.nextCursor).toBeTypeOf("string");
      expect(second.items).toEqual([medium]);
      expect(third.items).toEqual([small]);
      expect(third.nextCursor).toBeNull();
    });

    it("walks newest first when built with byCreatedAt", async () => {
      const newest = MemoryRepository.byCreatedAt<Asset, AssetFilter>();
      const older = await newest.insert(
        newAsset({ createdAt: new Date("2026-01-01T00:00:00.000Z") }),
      );
      const newer = await newest.insert(
        newAsset({ createdAt: new Date("2026-01-02T00:00:00.000Z") }),
      );

      const page = await newest.paginate({ limit: 10 });

      expect(page.items).toEqual([newer, older]);
    });

    it("orders ties in the direction of the last requested key", async () => {
      const one = await givenAsset({ key: "same.png" });
      const two = await givenAsset({ key: "same.png" });

      const page = await assets.paginate({ limit: 10, orderBy: { key: "desc" } });

      const expected = [one, two].sort((left, right) => (left.id < right.id ? 1 : -1));
      expect(page.items).toEqual(expected);
    });

    it("orders booleans false first", async () => {
      type Flag = { readonly id: string; readonly active: boolean };
      const flags = MemoryRepository.byId<Flag>();
      const off = await flags.insert({ id: "f_1", active: false });
      const on = await flags.insert({ id: "f_2", active: true });

      const ascending = await flags.paginate({ limit: 10, orderBy: { active: "asc" } });
      const descending = await flags.paginate({ limit: 10, orderBy: { active: "desc" } });

      expect(ascending.items).toEqual([off, on]);
      expect(descending.items).toEqual([on, off]);
    });

    it("rejects ordering by a value it cannot compare", async () => {
      type Note = { readonly id: string; readonly meta: { readonly author: string } };
      const notes = MemoryRepository.byId<Note, EntityFilter<Note>>();
      await notes.insert({ id: "n_1", meta: { author: "Ada" } });
      await notes.insert({ id: "n_2", meta: { author: "Grace" } });

      const error = await notes
        .paginate({ limit: 2, orderBy: { meta: "asc" } as unknown as OrderBy<Note> })
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(SpindlePaginationError);
      expect(error).toMatchObject({
        message: "orderBy values must be strings, numbers, booleans or dates",
      });
    });

    it("rejects an orderBy key the rows do not have", async () => {
      await givenAsset();

      await expect(
        assets.paginate({ limit: 2, orderBy: { nope: "asc" } as unknown as OrderBy<Asset> }),
      ).rejects.toThrow(SpindlePaginationError);
    });
  });
});
