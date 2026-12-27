import { describe, expect, it } from "vitest";
import {
  decodeCursor,
  encodeCursor,
  type OrderBy,
  resolveOrder,
  SpindlePaginationError,
  toPage,
} from "../../src/repository/pagination.js";
import type { Entity } from "../../src/repository/repository.js";

type Row = Entity & {
  name: string;
  size: number | null;
  active?: boolean;
  createdAt: Date;
};

const order = [
  { key: "name", direction: "asc" },
  { key: "size", direction: "desc" },
  { key: "active", direction: "asc" },
  { key: "note", direction: "asc" },
  { key: "createdAt", direction: "desc" },
] as const;

describe("resolveOrder", () => {
  it("appends the id with the direction of the last requested key", () => {
    expect(resolveOrder<Row>({ size: "desc" }, {})).toEqual([
      { key: "size", direction: "desc" },
      { key: "id", direction: "desc" },
    ]);
  });

  it("keeps an explicit id key in place", () => {
    expect(resolveOrder<Row>({ id: "desc", name: "asc" }, {})).toEqual([
      { key: "id", direction: "desc" },
      { key: "name", direction: "asc" },
    ]);
  });

  it("falls back to the repository's default order", () => {
    expect(resolveOrder<Row>(undefined, { createdAt: "desc" })).toEqual([
      { key: "createdAt", direction: "desc" },
      { key: "id", direction: "desc" },
    ]);
  });

  it("falls back to id ascending without a requested or default order", () => {
    expect(resolveOrder<Row>(undefined, {})).toEqual([{ key: "id", direction: "asc" }]);
    expect(resolveOrder<Row>({}, {})).toEqual([{ key: "id", direction: "asc" }]);
  });

  it("keeps every requested key in order and takes the id direction from the last", () => {
    expect(resolveOrder<Row>({ name: "asc", createdAt: "desc" }, {})).toEqual([
      { key: "name", direction: "asc" },
      { key: "createdAt", direction: "desc" },
      { key: "id", direction: "desc" },
    ]);
  });

  it("takes the repository default when the request names an empty order", () => {
    expect(resolveOrder<Row>({}, { createdAt: "desc" })).toEqual([
      { key: "createdAt", direction: "desc" },
      { key: "id", direction: "desc" },
    ]);
  });

  it("ignores undefined directions, as a merged object may carry", () => {
    const orderBy = { name: "asc", size: undefined } as unknown as OrderBy<Row>;

    expect(resolveOrder<Row>(orderBy, {})).toEqual([
      { key: "name", direction: "asc" },
      { key: "id", direction: "asc" },
    ]);
  });

  it("rejects a direction that is not asc or desc", () => {
    expect(() => resolveOrder<Row>({ name: "up" } as unknown as OrderBy<Row>, {})).toThrow(
      'orderBy direction for "name" must be "asc" or "desc"',
    );
  });
});

describe("cursor codec", () => {
  it("round-trips the order and the scalar values of a row", () => {
    const values = ["Ada", 42, false, null, new Date("2026-01-01T00:00:00.000Z")];

    const decoded = decodeCursor(encodeCursor(order, values));

    expect(decoded.order).toEqual(order);
    expect(decoded.values).toEqual(values);
    expect(decoded.values[4]).toBeInstanceOf(Date);
  });

  it("rejects a token that is not base64url JSON", () => {
    expect(() => decodeCursor("not-a-token")).toThrow("cursor is not a valid page token");
  });

  it("rejects a token whose payload has the wrong shape", () => {
    const token = (payload: unknown) =>
      Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");

    expect(() => decodeCursor(token(null))).toThrow(SpindlePaginationError);
    expect(() => decodeCursor(token([]))).toThrow(SpindlePaginationError);
    expect(() => decodeCursor(token({}))).toThrow(SpindlePaginationError);
    expect(() => decodeCursor(token({ o: "size", v: [] }))).toThrow(SpindlePaginationError);
    expect(() => decodeCursor(token({ o: [["size", "asc"]], v: "size" }))).toThrow(
      SpindlePaginationError,
    );
    expect(() => decodeCursor(token({ o: [[1, "asc"]], v: [1] }))).toThrow(SpindlePaginationError);
    expect(() => decodeCursor(token({ o: [["size", "up"]], v: [1] }))).toThrow(
      SpindlePaginationError,
    );
    expect(() => decodeCursor(token({ o: [["size", "asc", "id"]], v: [1] }))).toThrow(
      SpindlePaginationError,
    );
    expect(() => decodeCursor(token({ o: [["size", "asc"]], v: [] }))).toThrow(
      SpindlePaginationError,
    );
    expect(() => decodeCursor(token({ o: [["size", "asc"]], v: [{}] }))).toThrow(
      SpindlePaginationError,
    );
    expect(() =>
      decodeCursor(token({ o: [["size", "asc"]], v: [{ $date: 1, extra: 2 }] })),
    ).toThrow(SpindlePaginationError);
    expect(() =>
      decodeCursor(token({ o: [["size", "asc"]], v: [{ $date: "yesterday" }] })),
    ).toThrow(SpindlePaginationError);
  });

  it("refuses to encode values a cursor cannot carry", () => {
    expect(() => encodeCursor(order, [{ nested: true }])).toThrow(SpindlePaginationError);
    expect(() => encodeCursor(order, [undefined])).toThrow(SpindlePaginationError);
    expect(() => encodeCursor(order, [Number.NaN])).toThrow(SpindlePaginationError);
    expect(() => encodeCursor(order, [new Date(Number.NaN)])).toThrow(SpindlePaginationError);
  });
});

describe("SpindlePaginationError", () => {
  it("is a named TypeError thrown for a refused order or token", () => {
    const error = new SpindlePaginationError("cursor is not a valid page token");

    expect(error).toBeInstanceOf(TypeError);
    expect(error).toMatchObject({
      name: "SpindlePaginationError",
      message: "cursor is not a valid page token",
    });
    expect(() => resolveOrder<Row>({ name: "up" } as unknown as OrderBy<Row>, {})).toThrow(
      SpindlePaginationError,
    );
    expect(() => decodeCursor("not-a-token")).toThrow(SpindlePaginationError);
  });
});

describe("toPage", () => {
  const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const read = (item: { id: string }) => item.id;

  it("slices the rows and reads the cursor of the last item kept", () => {
    expect(toPage(rows, 2, read)).toEqual({ items: rows.slice(0, 2), nextCursor: "b" });
  });

  it("returns no cursor when the rows fit in the page or there are none", () => {
    expect(toPage(rows, 3, read)).toEqual({ items: rows, nextCursor: null });
    expect(toPage([], 5, read)).toEqual({ items: [], nextCursor: null });
  });
});
