import type { Page } from "@softzweig/spindle-core/repository";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { describe, expect, expectTypeOf, it } from "vitest";
import { type CreatedAtCursor, pagingByCreatedAt, type RowEntity } from "../../src/repository.js";
import { SqliteRepository } from "../../src/sqlite-core/repositories.js";

const notes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  body: text("body").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

type Note = { readonly id: string; readonly body: string; readonly createdAt: Date };

/** A sqlite-proxy connection that records the statements it runs and answers with no rows. */
const createProxy = (queries: string[] = []) =>
  drizzle(async (statement) => {
    queries.push(statement);

    return { rows: [] };
  });

describe("SqliteRepository.of", () => {
  it("takes the entity and cursor from the paging spec", () => {
    const repository = SqliteRepository.of(createProxy(), notes, pagingByCreatedAt<Note>);

    expectTypeOf(repository.findMany).returns.toEqualTypeOf<Promise<Note[]>>();
    expectTypeOf(repository.list).returns.toEqualTypeOf<
      Promise<Page<Note, CreatedAtCursor<Note>>>
    >();
  });

  it("defaults to the row itself instead of widening it with `Entity`", () => {
    const repository = SqliteRepository.of(createProxy(), notes);

    expectTypeOf(repository.findMany).returns.toEqualTypeOf<Promise<RowEntity<typeof notes>[]>>();
    expectTypeOf<RowEntity<typeof notes>>().toEqualTypeOf<typeof notes.$inferSelect>();
  });

  it("adds an id to a row that has none", () => {
    const keys = sqliteTable("keys", { key: text("key").notNull() });

    expectTypeOf<RowEntity<typeof keys>>().toHaveProperty("id").toEqualTypeOf<string | number>();
  });

  it("pages in the order its paging spec declares", async () => {
    const queries: string[] = [];
    const repository = SqliteRepository.of(createProxy(queries), notes, pagingByCreatedAt<Note>);

    await repository.list({ limit: 1 });

    expect(queries[0]).toContain('order by "notes"."created_at" desc, "notes"."id" desc');
  });
});
