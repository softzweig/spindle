import type { Page } from "@softzweig/spindle-core/repository";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { RowEntity } from "../../src/repository.js";
import { SqliteRepository } from "../../src/sqlite-core/repositories.js";

const notes = sqliteTable("notes", {
  id: text("id").primaryKey(),
  body: text("body").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
});

type Note = { readonly id: string; readonly body: string; readonly createdAt: Date };
type NoteFilter = { readonly body?: string };

/** A sqlite-proxy connection that records the statements it runs and answers with no rows. */
const createProxy = (queries: string[] = []) =>
  drizzle(async (statement) => {
    queries.push(statement);

    return { rows: [] };
  });

describe("SqliteRepository.of", () => {
  it("keeps a narrowed entity and its default order", () => {
    const repository = SqliteRepository.of<typeof notes, NoteFilter, Note>(createProxy(), notes, {
      orderBy: { createdAt: "desc" },
    });

    expectTypeOf(repository.findMany).returns.toEqualTypeOf<Promise<Note[]>>();
    expectTypeOf(repository.paginate).returns.toEqualTypeOf<Promise<Page<Note>>>();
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

  it("pages in the default order the options declare", async () => {
    const queries: string[] = [];
    const repository = SqliteRepository.of(createProxy(queries), notes, {
      orderBy: { createdAt: "desc" },
    });

    await repository.paginate({ limit: 1 });

    expect(queries[0]).toContain('order by "notes"."created_at" desc, "notes"."id" desc');
  });
});
