import { jsonb, pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pg-proxy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { containsMergeJson, mergeJson } from "../../src/pg-core/json.js";
import { PostgresRepository } from "../../src/pg-core/repositories.js";

vi.mock("../../src/pg-core/json.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/pg-core/json.js")>();

  return { ...actual, containsMergeJson: vi.fn(actual.containsMergeJson) };
});

const documents = pgTable("documents", {
  id: text("id").primaryKey(),
  data: jsonb("data"),
});

function createRepository() {
  const db = drizzle(async (_sql, params) => {
    void params;

    return { rows: [["l_1", {}]] };
  });

  return PostgresRepository.of(db, documents);
}

describe("JSON merge traversal performance", () => {
  const contains = vi.mocked(containsMergeJson);

  beforeEach(() => {
    contains.mockClear();
  });

  it("skips scanning a large value wrapped in mergeJson", async () => {
    const repository = createRepository();
    const data = Object.fromEntries(
      Array.from({ length: 1_000 }, (_, index) => [`key_${index}`, { value: index }]),
    );

    await repository.patch("l_1", mergeJson({ data: mergeJson(data) }));

    expect(contains).not.toHaveBeenCalled();
  });

  it("skips scanning a field value wrapped in mergeJson", async () => {
    const repository = createRepository();

    await repository.patch("l_1", { data: mergeJson({ theme: "dark" }) });

    expect(contains).not.toHaveBeenCalled();
  });

  it("scans once for mergeJson markers in a plain JSON replacement", async () => {
    const repository = createRepository();

    await repository.patch("l_1", { data: { theme: "dark", nested: { a: 1 } } });

    expect(contains).toHaveBeenCalledTimes(1);
  });

  it("scans once for a plain JSON field in a wrapped patch", async () => {
    const repository = createRepository();

    await repository.patch("l_1", mergeJson({ data: { theme: "dark", nested: { a: 1 } } }));

    expect(contains).toHaveBeenCalledTimes(1);
  });
});
