import { ErrorCode } from "@calcom/lib/errorCodes";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";

const findManyMock: Mock = vi.hoisted(() => vi.fn());

vi.mock("@calcom/prisma", () => ({
  prisma: { user: { findMany: findManyMock } },
}));

import { findUserIdByInsensitiveField } from "./findUserIdByInsensitiveField";

const select = { id: true, email: true, identityProviderId: true };
const row = (id: number, email: string, identityProviderId: string | null = null) => ({
  id,
  email,
  identityProviderId,
});
const fastQuery = (where: Record<string, unknown>) => ({
  where,
  select,
  orderBy: { id: "asc" },
  take: 1,
});
const scanQuery = (where: Record<string, unknown>) => ({
  where,
  select,
  orderBy: { id: "asc" },
  take: 200,
});

describe("findUserIdByInsensitiveField", () => {
  beforeEach(() => {
    findManyMock.mockReset();
  });

  it("resolves exact and lowercase matches through the indexed IN query without scanning", async () => {
    findManyMock.mockResolvedValueOnce([row(7, "ada@example.invalid")]);
    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "ada@example.invalid" })
    ).resolves.toBe(7);
    expect(findManyMock).toHaveBeenCalledTimes(1);
    expect(findManyMock).toHaveBeenCalledWith(fastQuery({ email: { in: ["ada@example.invalid"] } }));

    findManyMock.mockReset();
    findManyMock.mockResolvedValueOnce([row(12, "ada@example.invalid")]);
    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "ADA@Example.Invalid" })
    ).resolves.toBe(12);
    expect(findManyMock).toHaveBeenCalledTimes(1);
    expect(findManyMock).toHaveBeenCalledWith(
      fastQuery({ email: { in: ["ADA@Example.Invalid", "ada@example.invalid"] } })
    );
  });

  it("falls back to the batched contains scan when a mixed-case stored value misses the fast path", async () => {
    const batch = Array.from({ length: 200 }, (_, i) => row(i + 1, `prefix-${i + 1}-ada@example.invalid`));
    findManyMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(batch)
      .mockResolvedValueOnce([row(205, "Ada@Example.Invalid")]);

    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "ADA@EXAMPLE.INVALID" })
    ).resolves.toBe(205);

    expect(findManyMock).toHaveBeenCalledTimes(3);
    expect(findManyMock).toHaveBeenNthCalledWith(
      1,
      fastQuery({ email: { in: ["ADA@EXAMPLE.INVALID", "ada@example.invalid"] } })
    );
    expect(findManyMock).toHaveBeenNthCalledWith(2, scanQuery({ email: { contains: expect.any(String) } }));
    expect(findManyMock).toHaveBeenNthCalledWith(
      3,
      scanQuery({ email: { contains: expect.any(String) }, id: { gt: 200 } })
    );
  });

  it("skips the IN fast path for LIKE wildcards and escape characters to preserve lowest-id matching", async () => {
    findManyMock.mockResolvedValueOnce([row(3, "axb@example.invalid"), row(4, "a_b@example.invalid")]);
    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "a_b@example.invalid" })
    ).resolves.toBe(3);
    expect(findManyMock).toHaveBeenCalledTimes(1);
    expect(findManyMock).toHaveBeenCalledWith(scanQuery({ email: { contains: expect.any(String) } }));

    findManyMock.mockReset();
    findManyMock.mockResolvedValueOnce([row(8, "a123b@example.invalid")]);
    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "a%b@example.invalid" })
    ).resolves.toBe(8);
    expect(findManyMock).toHaveBeenCalledTimes(1);
    expect(findManyMock).toHaveBeenCalledWith(scanQuery({ email: { contains: expect.any(String) } }));

    findManyMock.mockReset();
    findManyMock.mockResolvedValueOnce([row(3, "axb@example.invalid"), row(4, "a_b@example.invalid")]);
    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "a\\_b@example.invalid" })
    ).resolves.toBe(4);
    expect(findManyMock).toHaveBeenCalledTimes(1);
    expect(findManyMock).toHaveBeenCalledWith(scanQuery({ email: { contains: expect.any(String) } }));
  });

  it("rejects a pattern ending in a backslash escape before querying", async () => {
    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "ada@example.invalid\\" })
    ).rejects.toMatchObject({ code: ErrorCode.BadRequest });
    expect(findManyMock).not.toHaveBeenCalled();
  });

  it("preserves PostgreSQL Unicode case-folding across kelvin sign, long s, dotted I, and glibc divergences", async () => {
    findManyMock.mockResolvedValueOnce([]).mockResolvedValueOnce([row(5, "kelvin\u212a@example.invalid")]);
    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "KELVINK@example.invalid" })
    ).resolves.toBe(5);
    expect(findManyMock).toHaveBeenCalledTimes(2);

    findManyMock.mockReset();
    findManyMock.mockResolvedValueOnce([row(6, "kelvink@example.invalid")]);
    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "kelvin\u212a@example.invalid" })
    ).resolves.toBe(6);
    expect(findManyMock).toHaveBeenCalledTimes(1);
    expect(findManyMock).toHaveBeenCalledWith(
      fastQuery({ email: { in: ["kelvin\u212a@example.invalid", "kelvink@example.invalid"] } })
    );

    findManyMock.mockReset();
    findManyMock.mockResolvedValueOnce([]).mockResolvedValueOnce([row(9, "ma\u017fs@example.invalid")]);
    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "mass@example.invalid" })
    ).resolves.toBeNull();

    findManyMock.mockReset();
    findManyMock.mockResolvedValueOnce([row(10, "ma\u017fs@example.invalid")]);
    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "ma\u017fs@example.invalid" })
    ).resolves.toBe(10);
    expect(findManyMock).toHaveBeenCalledTimes(1);

    // PostgreSQL folds dotted capital İ to ASCII "i" (not JS "i\u0307").
    findManyMock.mockReset();
    findManyMock.mockResolvedValueOnce([row(12, "i@example.invalid")]);
    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "\u0130@example.invalid" })
    ).resolves.toBe(12);
    expect(findManyMock).toHaveBeenCalledTimes(1);
    expect(findManyMock).toHaveBeenCalledWith(
      fastQuery({ email: { in: ["\u0130@example.invalid", "i@example.invalid"] } })
    );

    // Candidate verification rejects non-matching rows returned on the fast path and falls back.
    findManyMock.mockReset();
    findManyMock
      .mockResolvedValueOnce([row(11, "i\u0307@example.invalid")])
      .mockResolvedValueOnce([row(12, "i@example.invalid")]);
    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "\u0130@example.invalid" })
    ).resolves.toBe(12);
    expect(findManyMock).toHaveBeenCalledTimes(2);

    // Characters PostgreSQL glibc leaves unfolded stay exact on the fast path.
    findManyMock.mockReset();
    findManyMock.mockResolvedValueOnce([]).mockResolvedValueOnce([row(13, "\u{16EBB}@example.invalid")]);
    await expect(
      findUserIdByInsensitiveField({ field: "email", value: "\u{16EA0}@example.invalid" })
    ).resolves.toBeNull();
    expect(findManyMock).toHaveBeenNthCalledWith(
      1,
      fastQuery({ email: { in: ["\u{16EA0}@example.invalid"] } })
    );
  });

  it("applies caller where filters on both fast and fallback paths without clobbering colliding keys", async () => {
    findManyMock.mockResolvedValueOnce([row(21, "ada@example.invalid", "provider-1")]);
    await expect(
      findUserIdByInsensitiveField({
        where: { identityProvider: "GOOGLE" },
        field: "identityProviderId",
        value: "PROVIDER-1",
      })
    ).resolves.toBe(21);
    expect(findManyMock).toHaveBeenCalledTimes(1);
    expect(findManyMock).toHaveBeenCalledWith(
      fastQuery({ identityProvider: "GOOGLE", identityProviderId: { in: ["PROVIDER-1", "provider-1"] } })
    );

    findManyMock.mockReset();
    findManyMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([row(22, "ada@example.invalid", "Provider-1")]);
    await expect(
      findUserIdByInsensitiveField({
        where: { identityProvider: "SAML" },
        field: "identityProviderId",
        value: "PROVIDER-1",
      })
    ).resolves.toBe(22);
    expect(findManyMock).toHaveBeenCalledTimes(2);
    expect(findManyMock).toHaveBeenNthCalledWith(
      2,
      scanQuery({ identityProvider: "SAML", identityProviderId: { contains: expect.any(String) } })
    );

    findManyMock.mockReset();
    const batch = Array.from({ length: 200 }, (_, i) => row(i + 1, `prefix-${i + 1}-ada@example.invalid`));
    findManyMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(batch)
      .mockResolvedValueOnce([row(205, "Ada@Example.Invalid")]);
    await expect(
      findUserIdByInsensitiveField({
        where: { id: { not: 201 } },
        field: "email",
        value: "ADA@EXAMPLE.INVALID",
      })
    ).resolves.toBe(205);
    expect(findManyMock).toHaveBeenNthCalledWith(
      3,
      scanQuery({ AND: [{ id: { not: 201 } }, { email: { contains: expect.any(String) }, id: { gt: 200 } }] })
    );
  });
});
