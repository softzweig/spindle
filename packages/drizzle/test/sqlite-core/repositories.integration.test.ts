import { createClient } from "@libsql/client";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeRepositoryContract } from "../../../core/test/contract/repository.contract.js";
import { SqliteRepository } from "../../src/sqlite-core/repositories.js";
import type { AssetSizeFilter } from "../support/assets.js";
import { createTableSql } from "../support/drizzle-ddl.js";

const assets = sqliteTable("assets", {
  id: text("id").primaryKey(),
  key: text("key").notNull(),
  size: integer("size").notNull(),
  note: text("note"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

const assetsDdl = createTableSql(assets);

/** The shared repository contract, against libSQL. */
describeRepositoryContract("sqlite-core", async () => {
  const client = createClient({ url: ":memory:" });
  const db = drizzle(client);

  await client.execute(assetsDdl);

  return {
    assets: SqliteRepository.of(db, assets),
    assetsBySize: SqliteRepository.of<typeof assets, AssetSizeFilter>(db, assets),
    assetsNewest: SqliteRepository.of(db, assets, { orderBy: { createdAt: "desc" } }),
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
    await client.execute(createTableSql(notes));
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
