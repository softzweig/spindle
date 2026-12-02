import { PGlite } from "@electric-sql/pglite";
import { pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Asset,
  describeRepositoryContract,
} from "../../../core/test/contract/repository.contract.js";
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
