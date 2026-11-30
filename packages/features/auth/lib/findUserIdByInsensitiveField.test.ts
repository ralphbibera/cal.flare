import { ErrorCode } from "@calcom/lib/errorCodes";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";

const findManyMock: Mock = vi.hoisted(() => vi.fn());

vi.mock("@calcom/prisma", () => ({
  prisma: {
    user: {
      findMany: findManyMock,
    },
  },
}));

import { findUserIdByInsensitiveField } from "./findUserIdByInsensitiveField";

const expectedSelect = {
  id: true,
  email: true,
  identityProviderId: true,
};

describe("findUserIdByInsensitiveField", () => {
  beforeEach(() => {
    findManyMock.mockReset();
  });

  it("resolves an exact lowercase match through the indexed IN query without scanning", async () => {
    findManyMock.mockResolvedValueOnce([{ id: 7, email: "ada@example.invalid", identityProviderId: null }]);

    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "ada@example.invalid" })
    ).resolves.toBe(7);

    expect(findManyMock).toHaveBeenCalledTimes(1);
    expect(findManyMock).toHaveBeenCalledWith({
      where: { email: { in: ["ada@example.invalid"] } },
      select: expectedSelect,
      orderBy: { id: "asc" },
    });
  });

  it("deduplicates exact and lowercased candidates and skips the contains scan on a lowercase hit", async () => {
    findManyMock.mockResolvedValueOnce([{ id: 12, email: "ada@example.invalid", identityProviderId: null }]);

    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "ADA@Example.Invalid" })
    ).resolves.toBe(12);

    expect(findManyMock).toHaveBeenCalledTimes(1);
    expect(findManyMock).toHaveBeenCalledWith({
      where: { email: { in: ["ADA@Example.Invalid", "ada@example.invalid"] } },
      select: expectedSelect,
      orderBy: { id: "asc" },
    });
  });

  it("falls back to the batched contains scan when a mixed-case stored value misses the fast path", async () => {
    const nonMatchingBatch = Array.from({ length: 200 }, (_, index) => ({
      id: index + 1,
      email: `prefix-${index + 1}-ada@example.invalid`,
      identityProviderId: null,
    }));
    findManyMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(nonMatchingBatch)
      .mockResolvedValueOnce([{ id: 205, email: "Ada@Example.Invalid", identityProviderId: null }]);

    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "ADA@EXAMPLE.INVALID" })
    ).resolves.toBe(205);

    expect(findManyMock).toHaveBeenCalledTimes(3);
    expect(findManyMock).toHaveBeenNthCalledWith(1, {
      where: { email: { in: ["ADA@EXAMPLE.INVALID", "ada@example.invalid"] } },
      select: expectedSelect,
      orderBy: { id: "asc" },
    });
    expect(findManyMock).toHaveBeenNthCalledWith(2, {
      where: { email: { contains: expect.any(String) } },
      select: expectedSelect,
      orderBy: { id: "asc" },
      take: 200,
    });
    expect(findManyMock).toHaveBeenNthCalledWith(3, {
      where: { email: { contains: expect.any(String) }, id: { gt: 200 } },
      select: expectedSelect,
      orderBy: { id: "asc" },
      take: 200,
    });
  });

  it("skips the IN fast path for LIKE wildcards and escape characters to preserve lowest-id matching", async () => {
    findManyMock.mockResolvedValueOnce([
      { id: 3, email: "axb@example.invalid", identityProviderId: null },
      { id: 4, email: "a_b@example.invalid", identityProviderId: null },
    ]);

    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "a_b@example.invalid" })
    ).resolves.toBe(3);

    expect(findManyMock).toHaveBeenCalledTimes(1);
    expect(findManyMock).toHaveBeenCalledWith({
      where: { email: { contains: expect.any(String) } },
      select: expectedSelect,
      orderBy: { id: "asc" },
      take: 200,
    });

    findManyMock.mockReset();
    findManyMock.mockResolvedValueOnce([{ id: 8, email: "a123b@example.invalid", identityProviderId: null }]);

    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "a%b@example.invalid" })
    ).resolves.toBe(8);

    expect(findManyMock).toHaveBeenCalledTimes(1);
    expect(findManyMock).toHaveBeenCalledWith({
      where: { email: { contains: expect.any(String) } },
      select: expectedSelect,
      orderBy: { id: "asc" },
      take: 200,
    });

    findManyMock.mockReset();
    findManyMock.mockResolvedValueOnce([
      { id: 3, email: "axb@example.invalid", identityProviderId: null },
      { id: 4, email: "a_b@example.invalid", identityProviderId: null },
    ]);

    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "a\\_b@example.invalid" })
    ).resolves.toBe(4);

    expect(findManyMock).toHaveBeenCalledTimes(1);
    expect(findManyMock).toHaveBeenCalledWith({
      where: { email: { contains: expect.any(String) } },
      select: expectedSelect,
      orderBy: { id: "asc" },
      take: 200,
    });
  });

  it("rejects a pattern ending in a backslash escape before querying", async () => {
    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "ada@example.invalid\\" })
    ).rejects.toMatchObject({ code: ErrorCode.BadRequest });

    expect(findManyMock).not.toHaveBeenCalled();
  });

  it("preserves PostgreSQL Unicode case-folding semantics across kelvin sign, long s, and glibc divergences", async () => {
    findManyMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 5, email: "kelvin\u212a@example.invalid", identityProviderId: null }]);

    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "KELVINK@example.invalid" })
    ).resolves.toBe(5);

    expect(findManyMock).toHaveBeenCalledTimes(2);
    expect(findManyMock).toHaveBeenNthCalledWith(2, {
      where: { email: { contains: expect.any(String) } },
      select: expectedSelect,
      orderBy: { id: "asc" },
      take: 200,
    });

    findManyMock.mockReset();
    findManyMock.mockResolvedValueOnce([
      { id: 6, email: "kelvink@example.invalid", identityProviderId: null },
    ]);

    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "kelvin\u212a@example.invalid" })
    ).resolves.toBe(6);
    expect(findManyMock).toHaveBeenCalledTimes(1);

    findManyMock.mockReset();
    findManyMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 9, email: "ma\u017fs@example.invalid", identityProviderId: null }]);

    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "mass@example.invalid" })
    ).resolves.toBeNull();

    findManyMock.mockReset();
    findManyMock.mockResolvedValueOnce([
      { id: 10, email: "ma\u017fs@example.invalid", identityProviderId: null },
    ]);

    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "ma\u017fs@example.invalid" })
    ).resolves.toBe(10);
    expect(findManyMock).toHaveBeenCalledTimes(1);

    findManyMock.mockReset();
    findManyMock
      .mockResolvedValueOnce([{ id: 11, email: "i\u0307@example.invalid", identityProviderId: null }])
      .mockResolvedValueOnce([{ id: 12, email: "i@example.invalid", identityProviderId: null }]);

    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "\u0130@example.invalid" })
    ).resolves.toBe(12);
    expect(findManyMock).toHaveBeenCalledTimes(2);
  });

  it("applies caller where filters on both fast and fallback paths", async () => {
    findManyMock.mockResolvedValueOnce([
      { id: 21, email: "ada@example.invalid", identityProviderId: "provider-1" },
    ]);

    await expect(
      findUserIdByInsensitiveField({
        where: { identityProvider: "GOOGLE" },
        field: "identityProviderId",
        value: "PROVIDER-1",
      })
    ).resolves.toBe(21);

    expect(findManyMock).toHaveBeenCalledTimes(1);
    expect(findManyMock).toHaveBeenCalledWith({
      where: {
        identityProvider: "GOOGLE",
        identityProviderId: { in: ["PROVIDER-1", "provider-1"] },
      },
      select: expectedSelect,
      orderBy: { id: "asc" },
    });

    findManyMock.mockReset();
    findManyMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 22, email: "ada@example.invalid", identityProviderId: "Provider-1" }]);

    await expect(
      findUserIdByInsensitiveField({
        where: { identityProvider: "SAML" },
        field: "identityProviderId",
        value: "PROVIDER-1",
      })
    ).resolves.toBe(22);

    expect(findManyMock).toHaveBeenCalledTimes(2);
    expect(findManyMock).toHaveBeenNthCalledWith(1, {
      where: {
        identityProvider: "SAML",
        identityProviderId: { in: ["PROVIDER-1", "provider-1"] },
      },
      select: expectedSelect,
      orderBy: { id: "asc" },
    });
    expect(findManyMock).toHaveBeenNthCalledWith(2, {
      where: {
        identityProvider: "SAML",
        identityProviderId: { contains: expect.any(String) },
      },
      select: expectedSelect,
      orderBy: { id: "asc" },
      take: 200,
    });
  });
});
