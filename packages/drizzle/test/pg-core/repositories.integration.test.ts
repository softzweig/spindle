import { PGlite } from "@electric-sql/pglite";
import { pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Asset,
  describeRepositoryContract,
} from "../../../core/test/contract/repository.contract.js";
import { and, between, eq, gt, ilike, like, lt, or } from "../../src/filter.js";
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
