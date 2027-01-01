import { describe, expect, it } from "vitest";
import {
  decodeCursor,
  encodeCursor,
  type FetchPageRequest,
  type LogicalOrder,
  type OrderBy,
  type Page,
  SpindlePaginationError,
} from "../../src/repository/pagination.js";
import { AbstractRepository } from "../../src/repository/repository.abstract.js";
import { RepositoryError } from "../../src/repository/repository.error.js";
import type {
  Entity,
  EntityFilter,
  EntityId,
  EntityInsert,
  EntityPatch,
  RepositoryContext,
} from "../../src/repository/repository.js";
import { SpindleErrorCode } from "../../src/result.js";

type User = Entity & { name: string; age: number };
type UserId = EntityId<User>;
type UserFilter = EntityFilter<User>;
type UserInsert = EntityInsert<User>;
type UserPatch = EntityPatch<User>;

const ada: User = { id: 1, name: "Ada", age: 36 };
const grace: User = { id: 2, name: "Grace", age: 45 };

class RecordingRepository extends AbstractRepository<User, RepositoryContext, UserFilter> {
  findManyResult: User[] = [];
  fetchPageResult: User[] = [];
  patchWhereResult: User[] = [];
  deleteWhereResult: User[] = [];

  readonly idFilterCalls: UserId[][] = [];
  readonly findManyCalls: Array<Readonly<UserFilter & { limit?: number }>> = [];
  readonly fetchPageCalls: Array<Readonly<FetchPageRequest<User, UserFilter>>> = [];
  readonly patchWhereCalls: Array<{ filter: Readonly<UserFilter>; patch: UserPatch }> = [];
  readonly deleteWhereCalls: Array<Readonly<UserFilter>> = [];

  async findMany(filter: Readonly<UserFilter & { limit?: number }>): Promise<User[]> {
    this.findManyCalls.push(filter);
    return this.findManyResult;
  }

  protected async fetchPage(
    request: Readonly<FetchPageRequest<User, UserFilter>>,
  ): Promise<User[]> {
    this.fetchPageCalls.push(request);
    return this.fetchPageResult;
  }

  async insert(_dto: Readonly<UserInsert>): Promise<User> {
    return ada;
  }

  async patchWhere(filter: Readonly<UserFilter>, patch: UserPatch): Promise<User[]> {
    this.patchWhereCalls.push({ filter, patch });
    return this.patchWhereResult;
  }

  async deleteWhere(filter: Readonly<UserFilter>): Promise<User[]> {
    this.deleteWhereCalls.push(filter);
    return this.deleteWhereResult;
  }

  idFilter(ids: readonly UserId[]): UserFilter {
    this.idFilterCalls.push([...ids]);
    return { id: [...ids] };
  }

  paginateCustom<TRow>(
    request: Readonly<{
      order: LogicalOrder;
      limit: number;
      cursor?: string;
      fetch: (after: readonly unknown[] | undefined, limit: number) => Promise<readonly TRow[]>;
      cursorValues: (row: TRow) => readonly unknown[];
    }>,
  ): Promise<Page<TRow>> {
    return this.paginateRows(request);
  }
}

function neverCalled<T>(): Promise<T> {
  return Promise.reject(new Error("Transaction runner must not be called"));
}

function createRepository(orderBy?: OrderBy<User>) {
  return new RecordingRepository({
    context: { isInTransaction: false },
    createTransaction: neverCalled,
    orderBy,
  });
}

describe("AbstractRepository lookups", () => {
  it("findById queries by id and returns the first match", async () => {
    const repository = createRepository();
    repository.findManyResult = [ada];

    await expect(repository.findById(1)).resolves.toBe(ada);
    expect(repository.idFilterCalls).toEqual([[1]]);
    expect(repository.findManyCalls).toEqual([{ id: [1], limit: 1 }]);
  });

  it("findById returns null when nothing matches", async () => {
    const repository = createRepository();

    await expect(repository.findById(2)).resolves.toBeNull();
  });

  it("findByIds queries all ids at once", async () => {
    const repository = createRepository();
    repository.findManyResult = [ada, grace];

    await expect(repository.findByIds([1, 2])).resolves.toEqual([ada, grace]);
    expect(repository.idFilterCalls).toEqual([[1, 2]]);
  });

  it("findByIds short-circuits an empty list", async () => {
    const repository = createRepository();

    await expect(repository.findByIds([])).resolves.toEqual([]);
    expect(repository.idFilterCalls).toEqual([]);
    expect(repository.findManyCalls).toEqual([]);
  });

  it("findOne returns the first match and asks for a single row", async () => {
    const repository = createRepository();
    const filter: UserFilter = { name: "Ada" };
    repository.findManyResult = [ada, grace];

    await expect(repository.findOne(filter)).resolves.toBe(ada);
    expect(repository.findManyCalls[0]).toEqual({ name: "Ada", limit: 1 });
  });

  it("findOne returns null when nothing matches", async () => {
    const repository = createRepository();

    await expect(repository.findOne({ name: "Nobody" })).resolves.toBeNull();
  });

  it("exists reports whether a row matches", async () => {
    const repository = createRepository();
    const filter: UserFilter = { age: 36 };

    repository.findManyResult = [ada];
    await expect(repository.exists(filter)).resolves.toBe(true);

    repository.findManyResult = [];
    await expect(repository.exists(filter)).resolves.toBe(false);
  });

  it("count returns the number of matching rows", async () => {
    const repository = createRepository();
    const filter: UserFilter = { age: 36 };
    repository.findManyResult = [ada, grace];

    await expect(repository.count(filter)).resolves.toBe(2);
    expect(repository.findManyCalls[0]).toBe(filter);
  });
});

describe("AbstractRepository mutations", () => {
  it("patch updates through patchWhere and returns the first row", async () => {
    const repository = createRepository();
    const patch: UserPatch = { name: "Augusta" };
    const updated: User = { ...ada, name: "Augusta" };
    repository.patchWhereResult = [updated];

    await expect(repository.patch(1, patch)).resolves.toBe(updated);
    expect(repository.idFilterCalls).toEqual([[1]]);
    expect(repository.patchWhereCalls).toEqual([{ filter: { id: [1] }, patch }]);
  });

  it("patch throws a not found repository error when no row matches", async () => {
    const repository = createRepository();

    const error = await repository.patch(2, { name: "Nobody" }).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(RepositoryError);
    expect(error).toMatchObject({
      message: "Entity with id 2 not found",
      code: SpindleErrorCode.NOT_FOUND,
      details: { id: 2 },
    });
  });

  it("delete removes through deleteWhere", async () => {
    const repository = createRepository();
    repository.deleteWhereResult = [ada];

    await expect(repository.delete([1])).resolves.toEqual([ada]);
    expect(repository.idFilterCalls).toEqual([[1]]);
    expect(repository.deleteWhereCalls).toEqual([{ id: [1] }]);
  });

  it("delete short-circuits an empty list", async () => {
    const repository = createRepository();

    await expect(repository.delete([])).resolves.toEqual([]);
    expect(repository.deleteWhereCalls).toEqual([]);
  });
});

describe("AbstractRepository paginate", () => {
  it("asks for one row more than the page holds, in the default id order", async () => {
    const repository = createRepository();

    await repository.paginate({ limit: 2 });

    expect(repository.fetchPageCalls).toEqual([
      {
        where: undefined,
        order: [{ key: "id", direction: "asc" }],
        after: undefined,
        limit: 3,
      },
    ]);
  });

  it("returns the page and an opaque cursor for its last item", async () => {
    const repository = createRepository();
    repository.fetchPageResult = [ada, grace, { id: 3, name: "Lin", age: 27 }];

    const page = await repository.paginate({ limit: 2 });

    expect(page.items).toEqual([ada, grace]);
    expect(decodeCursor(page.nextCursor ?? "")).toEqual({
      order: [{ key: "id", direction: "asc" }],
      values: [grace.id],
    });
  });

  it("returns no next cursor for the last page", async () => {
    const repository = createRepository();
    repository.fetchPageResult = [ada];

    const page = await repository.paginate({ limit: 2 });

    expect(page.items).toEqual([ada]);
    expect(page.nextCursor).toBeNull();
  });

  it("returns no next cursor when the page is empty", async () => {
    const page = await createRepository().paginate({ limit: 2 });

    expect(page).toEqual({ items: [], nextCursor: null });
  });

  it("forwards the where clause and the decoded cursor values", async () => {
    const repository = createRepository();
    const where: UserFilter = { name: "Ada" };
    const cursor = encodeCursor([{ key: "id", direction: "asc" }], [2]);

    await repository.paginate({ limit: 5, cursor, where });

    expect(repository.fetchPageCalls[0]).toEqual({
      where,
      order: [{ key: "id", direction: "asc" }],
      after: [2],
      limit: 6,
    });
  });

  it("resolves a requested order and appends the id with its last direction", async () => {
    const repository = createRepository();

    await repository.paginate({ limit: 2, orderBy: { age: "desc" } });

    expect(repository.fetchPageCalls[0]?.order).toEqual([
      { key: "age", direction: "desc" },
      { key: "id", direction: "desc" },
    ]);
  });

  it("keeps an explicit id key where it was given", async () => {
    const repository = createRepository();

    await repository.paginate({ limit: 2, orderBy: { id: "desc", age: "asc" } });

    expect(repository.fetchPageCalls[0]?.order).toEqual([
      { key: "id", direction: "desc" },
      { key: "age", direction: "asc" },
    ]);
  });

  it("falls back to the repository's default order when the request names none", async () => {
    const repository = createRepository({ name: "asc" });

    await repository.paginate({ limit: 2 });

    expect(repository.fetchPageCalls[0]?.order).toEqual([
      { key: "name", direction: "asc" },
      { key: "id", direction: "asc" },
    ]);
  });

  it("rejects a cursor read in another order", async () => {
    const repository = createRepository();
    repository.fetchPageResult = [ada, grace];

    const first = await repository.paginate({ limit: 1 });

    const error = await repository
      .paginate({
        limit: 1,
        cursor: first.nextCursor ?? undefined,
        orderBy: { age: "asc" },
      })
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(SpindlePaginationError);
    expect(error).toMatchObject({ message: "cursor does not match the requested orderBy" });
  });

  it("rejects a cursor read in the opposite direction", async () => {
    const repository = createRepository();
    repository.fetchPageResult = [ada, grace];

    const first = await repository.paginate({ limit: 1, orderBy: { age: "asc" } });

    await expect(
      repository.paginate({
        limit: 1,
        cursor: first.nextCursor ?? undefined,
        orderBy: { age: "desc" },
      }),
    ).rejects.toThrow(SpindlePaginationError);
    expect(repository.fetchPageCalls).toHaveLength(1);
  });

  it("rejects a cursor that is not a page token", async () => {
    const repository = createRepository();

    await expect(repository.paginate({ limit: 2, cursor: "nope" })).rejects.toThrow(
      SpindlePaginationError,
    );
  });

  it("rejects an orderBy direction that is not asc or desc", async () => {
    const repository = createRepository();

    await expect(
      repository.paginate({ limit: 2, orderBy: { age: "up" } as unknown as OrderBy<User> }),
    ).rejects.toThrow(SpindlePaginationError);
  });

  it("rejects a page size that is not a positive integer", async () => {
    const repository = createRepository();

    await expect(repository.paginate({ limit: 0 })).rejects.toThrow("page limit must be");
    await expect(repository.paginate({ limit: -1 })).rejects.toThrow(RangeError);
    await expect(repository.paginate({ limit: 2.5 })).rejects.toThrow(RangeError);
    expect(repository.fetchPageCalls).toEqual([]);
  });

  it("paginates arbitrary rows in a logical order before they are projected", async () => {
    const repository = createRepository();
    const rows = [
      { user: ada, relevance: 0.9 },
      { user: grace, relevance: 0.4 },
    ];
    const fetched: Array<Readonly<{ after: readonly unknown[] | undefined; limit: number }>> = [];
    const order: LogicalOrder = [
      { key: "$search.relevance", direction: "desc" },
      { key: "id", direction: "asc" },
    ];

    const page = await repository.paginateCustom({
      order,
      limit: 1,
      fetch: async (after, limit) => {
        fetched.push({ after, limit });
        return rows;
      },
      cursorValues: (row) => [row.relevance, row.user.id],
    });

    expect(fetched).toEqual([{ after: undefined, limit: 2 }]);
    expect(page.items).toEqual([rows[0]]);
    expect(decodeCursor(page.nextCursor ?? "")).toEqual({ order, values: [0.9, ada.id] });
  });
});

describe("AbstractRepository transactions", () => {
  it("inherits transactional context handling", () => {
    const repository = createRepository();
    const original = repository.getContext();
    const next = { isInTransaction: true };

    const bound = repository.withContext(next);

    expect(bound).not.toBe(repository);
    expect(bound.getContext()).not.toBe(next);
    expect(bound.getContext()).toEqual(next);
    expect(repository.getContext()).toBe(original);
  });
});
