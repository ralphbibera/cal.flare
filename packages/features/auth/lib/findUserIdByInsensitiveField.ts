import { createIlikeMatcher, toSqliteContainsPrefilter, toSqliteIlike } from "@calcom/lib/postgres-ilike";
import { prisma } from "@calcom/prisma";
import type { Prisma } from "@calcom/prisma/client";

const CANDIDATE_BATCH_SIZE = 200;
const ILIKE_PATTERN_METACHARACTER = /[%_\\]/;

function getDirectLookupValues(value: string): string[] | null {
  if (ILIKE_PATTERN_METACHARACTER.test(value)) return null;
  const lowercase = toSqliteIlike(value).pattern;
  return lowercase === value ? [value] : [value, lowercase];
}

function buildScopedWhere(
  where: Prisma.UserWhereInput | undefined,
  filter: Prisma.UserWhereInput
): Prisma.UserWhereInput {
  if (!where) return filter;
  const hasKeyCollision = Object.keys(filter).some((key) => key in where);
  return hasKeyCollision ? { AND: [where, filter] } : { ...where, ...filter };
}

// Sign-in compares provider identities with PostgreSQL's `equals` + `mode: "insensitive"`, which SQLite cannot
// evaluate. Stored emails and provider IDs are almost always exact or lowercase, so probe the B-tree index first
// and fall back to the SQL prefilter scan only when mixed-case, wildcards, or Unicode folding require it.
export async function findUserIdByInsensitiveField({
  where,
  field,
  value,
}: {
  where?: Prisma.UserWhereInput;
  field: "email" | "identityProviderId";
  value: string;
}): Promise<number | null> {
  const matches = createIlikeMatcher(value);
  const directValues = getDirectLookupValues(value);
  if (directValues) {
    const directCandidates = await prisma.user.findMany({
      where: buildScopedWhere(where, { [field]: { in: directValues } }),
      select: { id: true, email: true, identityProviderId: true },
      orderBy: { id: "asc" },
      take: 1,
    });
    const directMatch = directCandidates.find((candidate) => matches(candidate[field]));
    if (directMatch) return directMatch.id;
  }

  const contains = toSqliteContainsPrefilter(value);
  let after: number | undefined;
  while (true) {
    const candidates = await prisma.user.findMany({
      where: buildScopedWhere(where, {
        [field]: { contains },
        ...(after !== undefined && { id: { gt: after } }),
      }),
      select: { id: true, email: true, identityProviderId: true },
      orderBy: { id: "asc" },
      take: CANDIDATE_BATCH_SIZE,
    });
    const match = candidates.find((candidate) => matches(candidate[field]));
    if (match) return match.id;
    if (candidates.length < CANDIDATE_BATCH_SIZE) return null;
    after = candidates[candidates.length - 1].id;
  }
}
