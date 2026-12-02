import { createClient } from "@libsql/client";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Asset,
  describeRepositoryContract,
} from "../../../core/test/contract/repository.contract.js";
import { type CreatedAtCursor, pagingByCreatedAt } from "../../src/repository.js";
import { SqliteRepository } from "../../src/sqlite-core/repositories.js";
import { type AssetFilter, type AssetSizeFilter, assetsDdl } from "../support/assets.js";

const assets = sqliteTable("assets", {
  id: text("id").primaryKey(),
  key: text("key").notNull(),
  size: integer("size").notNull(),
  note: text("note"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

/** The shared repository contract, against libSQL. */
describeRepositoryContract("sqlite-core", async () => {
  const client = createClient({ url: ":memory:" });
  const db = drizzle(client);

  await client.execute(assetsDdl);

  return {
    assets: SqliteRepository.of(db, assets),
    assetsBySize: SqliteRepository.of<typeof assets, AssetSizeFilter>(db, assets),
    assetsNewest: new SqliteRepository<typeof assets, Asset, AssetFilter, CreatedAtCursor<Asset>>(
      db,
      assets,
      pagingByCreatedAt(assets),
    ),
    reset: async () => {
      await client.execute('delete from "assets"');
    },
    close: async () => {
      client.close();
    },
  };
});

/** A table whose id and timestamp come from the database, not the caller. */
const notes = sqliteTable("notes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  body: text("body").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
});

describe("sqlite-core insert defaults", () => {
  const client = createClient({ url: ":memory:" });
  const repository = SqliteRepository.of(drizzle(client), notes);

  beforeAll(async () => {
    await client.execute(
      'create table "notes" ("id" integer primary key autoincrement, "body" text not null, "created_at" integer not null default (unixepoch()))',
    );
  });

  afterAll(() => {
    client.close();
  });

  it("inserts a row the database fills and returns the filled entity", async () => {
    const created = await repository.insert({ body: "hello" });

    expect(created.body).toBe("hello");
    expect(created.id).toBeTypeOf("number");
    expect(created.createdAt).toBeInstanceOf(Date);
  });
});
