import type { Page } from "@softzweig/spindle-core/repository";
import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { Asset } from "../../../core/test/contract/repository.contract.js";
import { PostgresRepository } from "../../src/pg-core/repositories.js";
import { type CreatedAtCursor, pagingByCreatedAt, type RowEntity } from "../../src/repository.js";
import { assets } from "../support/assets.js";

type Query = { sql: string; params: unknown[] };

/** A pg-proxy connection that records the statements it runs and answers with no rows. */
const createProxy = (queries: Query[] = []) =>
  drizzle(async (sql, params) => {
    queries.push({ sql, params });

    return { rows: [] };
  });

describe("PostgresRepository.of", () => {
  it("takes the entity and cursor from the paging spec", () => {
    const repository = PostgresRepository.of(createProxy(), assets, pagingByCreatedAt<Asset>);

    expectTypeOf(repository.findMany).returns.toEqualTypeOf<Promise<Asset[]>>();
    expectTypeOf(repository.list).returns.toEqualTypeOf<
      Promise<Page<Asset, CreatedAtCursor<Asset>>>
    >();
  });

  it("defaults to the row itself instead of widening it with `Entity`", () => {
    const repository = PostgresRepository.of(createProxy(), assets);

    expectTypeOf(repository.findMany).returns.toEqualTypeOf<Promise<RowEntity<typeof assets>[]>>();
    // The row already has an id, so the conditional keeps the selected type as it is.
    expectTypeOf<RowEntity<typeof assets>>().toEqualTypeOf<typeof assets.$inferSelect>();
  });

  it("pages in the order its paging spec declares", async () => {
    const queries: Query[] = [];
    const repository = PostgresRepository.of(
      createProxy(queries),
      assets,
      pagingByCreatedAt<Asset>,
    );

    await repository.list({ limit: 1 });

    expect(queries[0]?.sql).toContain('order by "assets"."created_at" desc, "assets"."id" desc');
  });
});
