/**
 * Formal verification model for `findUserIdByInsensitiveField` (Issue #328).
 *
 * Models the indexed `IN` fast path (`getDirectLookupValues` + `buildScopedWhere` +
 * `orderBy: { id: "asc" }` + `take: 1` + `createIlikeMatcher` verification) and batched keyset
 * `contains` fallback (`BATCH_SIZE = 2`) against a full-table `createIlikeMatcher` + `where` oracle.
 *
 * Run with:
 *   bunx --bun tla packages/features/auth/lib/findUserIdByInsensitiveField.tla.ts
 */

type Provider = "CAL" | "GOOGLE" | "SAML";
type ProviderFilter = "ANY" | "GOOGLE" | "SAML";
type LookupField = "email" | "identityProviderId";
type ExcludeId = 0 | 1 | 4;
type QueryValue =
  | "ada"
  | "ADA"
  | "Ada"
  | "a_b"
  | "a%b"
  | "a\\_b"
  | "a\\"
  | "kelvin\u212a"
  | "KELVINK"
  | "ma\u017fs"
  | "mass"
  | "\u0130"
  | "";
type RowPreset =
  | "empty"
  | "singleExact"
  | "multiBatchMixedCase"
  | "wildcardOrder"
  | "wildcardLiteralFirst"
  | "unicodeFolding"
  | "exactBeforeLowercase"
  | "lowercaseBeforeExact"
  | "duplicateProviderIds"
  | "mixedCaseShadow";

interface UserRow {
  id: number;
  email: string;
  identityProvider: Provider;
  identityProviderId: string | null;
}

const BATCH_SIZE = 2;
const ANY_ONE = -1;
const ANY_MANY = -2;
const BACKSLASH = 0x5c;
const PERCENT = 0x25;
const UNDERSCORE = 0x5f;
const MAX_ASCII = 0x7f;

// Subset of POSTGRES_LOWERCASE_RANGES: ASCII A-Z, É->é, İ->i (not JS i̇), K->k; ſ stays unfolded.
function pgLower(cp: number): number {
  if (cp >= 0x41 && cp <= 0x5a) return cp + 32;
  if (cp === 0x00c9) return 0x00e9;
  if (cp === 0x0130) return 0x0069;
  if (cp === 0x212a) return 0x006b;
  return cp;
}

function toLowerCodePoints(value: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < value.length; i++) out.push(pgLower(value.charCodeAt(i)));
  return out;
}

function compilePattern(pattern: string): number[] | null {
  const src = toLowerCodePoints(pattern);
  const tokens: number[] = [];
  for (let i = 0; i < src.length; i++) {
    const cp = src[i];
    if (cp === PERCENT) {
      if (tokens.length === 0 || tokens[tokens.length - 1] !== ANY_MANY) tokens.push(ANY_MANY);
    } else if (cp === UNDERSCORE) {
      tokens.push(ANY_ONE);
    } else if (cp === BACKSLASH) {
      i++;
      if (i === src.length) return null;
      tokens.push(src[i]);
    } else {
      tokens.push(cp);
    }
  }
  return tokens;
}

function matchesTokens(tokens: number[], value: number[]): boolean {
  let ti = 0;
  let vi = 0;
  let resumeT = -1;
  let resumeV = 0;
  while (vi < value.length) {
    const token = ti < tokens.length ? tokens[ti] : -99;
    if (token === ANY_MANY) {
      resumeT = ++ti;
      resumeV = vi;
    } else if (ti < tokens.length && (token === ANY_ONE || token === value[vi])) {
      ti++;
      vi++;
    } else if (resumeT !== -1) {
      ti = resumeT;
      vi = ++resumeV;
    } else {
      return false;
    }
  }
  while (ti < tokens.length && tokens[ti] === ANY_MANY) ti++;
  return ti === tokens.length;
}

function hasIlikeMeta(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === PERCENT || c === UNDERSCORE || c === BACKSLASH) return true;
  }
  return false;
}

function getDirectLookupValues(value: string, tokens: number[]): string[] | null {
  if (hasIlikeMeta(value)) return null;
  let lowercase = "";
  for (let i = 0; i < tokens.length; i++) lowercase += String.fromCharCode(tokens[i]);
  return lowercase === value ? [value] : [value, lowercase];
}

function toSqliteContainsPrefilter(tokens: number[]): string {
  let out = "";
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === ANY_MANY) out += "%";
    else if (
      t === ANY_ONE ||
      t === PERCENT ||
      t === UNDERSCORE ||
      t > MAX_ASCII ||
      t === 0x0069 ||
      t === 0x006b
    )
      out += "_";
    else out += String.fromCharCode(t);
  }
  let start = 0;
  let end = out.length;
  while (start < end && out.charCodeAt(start) === PERCENT) start++;
  while (end > start && out.charCodeAt(end - 1) === PERCENT) end--;
  return out.slice(start, end);
}

// SQLite LIKE '%prefilter%' folds only ASCII A-Z and treats % and _ as wildcards.
function sqliteContains(candidate: string | null, prefilter: string): boolean {
  if (candidate === null) return false;
  const raw = `%${prefilter}%`;
  const tokens: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const cp = raw.charCodeAt(i);
    if (cp === PERCENT) {
      if (tokens.length === 0 || tokens[tokens.length - 1] !== ANY_MANY) tokens.push(ANY_MANY);
    } else if (cp === UNDERSCORE) tokens.push(ANY_ONE);
    else tokens.push(cp >= 0x41 && cp <= 0x5a ? cp + 32 : cp);
  }
  const value: number[] = [];
  for (let i = 0; i < candidate.length; i++) {
    const cp = candidate.charCodeAt(i);
    value.push(cp >= 0x41 && cp <= 0x5a ? cp + 32 : cp);
  }
  return matchesTokens(tokens, value);
}

const mk = (
  id: number,
  email: string,
  identityProvider: Provider,
  identityProviderId: string | null
): UserRow => ({
  id,
  email,
  identityProvider,
  identityProviderId,
});

function buildPresetDb(preset: RowPreset): UserRow[] {
  if (preset === "empty") return [];
  if (preset === "singleExact") return [mk(1, "ada", "GOOGLE", "ada")];
  if (preset === "multiBatchMixedCase") {
    return [
      mk(1, "other-1", "GOOGLE", "other-1"),
      mk(2, "prefix-ada", "GOOGLE", "prefix-ada"),
      mk(3, "other-3", "SAML", null),
      mk(4, "Ada", "GOOGLE", "Ada"),
      mk(5, "", "SAML", ""),
    ];
  }
  if (preset === "wildcardOrder") {
    return [
      mk(1, "axb", "GOOGLE", "axb"),
      mk(2, "a_b", "GOOGLE", "a_b"),
      mk(3, "a123b", "SAML", "a123b"),
      mk(4, "a%b", "SAML", "a%b"),
    ];
  }
  if (preset === "wildcardLiteralFirst") {
    return [
      mk(1, "a_b", "GOOGLE", "a_b"),
      mk(2, "axb", "GOOGLE", "axb"),
      mk(3, "a%b", "SAML", "a%b"),
      mk(4, "a123b", "SAML", "a123b"),
    ];
  }
  if (preset === "unicodeFolding") {
    return [
      mk(1, "i\u0307", "GOOGLE", "i\u0307"),
      mk(2, "i", "GOOGLE", "i"),
      mk(3, "kelvin\u212a", "SAML", "kelvin\u212a"),
      mk(4, "ma\u017fs", "CAL", "ma\u017fs"),
      mk(5, "kelvink", "GOOGLE", "kelvink"),
    ];
  }
  if (preset === "exactBeforeLowercase")
    return [mk(1, "ADA", "GOOGLE", "ADA"), mk(2, "ada", "GOOGLE", "ada")];
  if (preset === "lowercaseBeforeExact")
    return [mk(1, "ada", "GOOGLE", "ada"), mk(2, "ADA", "GOOGLE", "ADA")];
  if (preset === "duplicateProviderIds") {
    return [
      mk(1, "u1", "GOOGLE", "ada"),
      mk(2, "u2", "GOOGLE", "ada"),
      mk(3, "u3", "SAML", null),
      mk(4, "u4", "SAML", "Ada"),
      mk(5, "u5", "SAML", "Ada"),
    ];
  }
  return [
    mk(1, "Ada", "GOOGLE", "Ada"),
    mk(2, "ada", "GOOGLE", "ada"),
    mk(3, "kelvin\u212a", "SAML", "kelvin\u212a"),
    mk(4, "kelvink", "SAML", "kelvink"),
  ];
}

let activePreset: RowPreset = "empty";
let hasChecked = false;
let lastQueryHasMeta = false;
let actualResult: number | null = null;
let actualThrewBadRequest = false;
let usedFastPath = false;
let usedFallback = false;
let dbQueryCount = 0;
let oracleMatchIds: number[] = [];
let oracleLowestId: number | null = null;
let oracleThrewBadRequest = false;
let directMatchIds: number[] = [];
let hasMixedCaseShadow = false;

export const selectPreset = (preset: RowPreset): void => {
  if (hasChecked || activePreset === preset) return;
  activePreset = preset;
};

export const runLookup = (
  field: LookupField,
  value: QueryValue,
  providerFilter: ProviderFilter,
  excludeId: ExcludeId
): void => {
  if (hasChecked) return;
  const rows = buildPresetDb(activePreset);
  const fieldOf = (row: UserRow): string | null => (field === "email" ? row.email : row.identityProviderId);
  const inScope = (row: UserRow): boolean =>
    (providerFilter === "ANY" || row.identityProvider === providerFilter) &&
    (excludeId === 0 || row.id !== excludeId);

  hasChecked = true;
  lastQueryHasMeta = hasIlikeMeta(value);
  actualResult = null;
  actualThrewBadRequest = false;
  usedFastPath = false;
  usedFallback = false;
  dbQueryCount = 0;
  oracleMatchIds = [];
  oracleLowestId = null;
  oracleThrewBadRequest = false;
  directMatchIds = [];
  hasMixedCaseShadow = false;

  const tokens = compilePattern(value);
  if (tokens === null) {
    actualThrewBadRequest = true;
    oracleThrewBadRequest = true;
    return;
  }

  const matches = (candidate: string | null): boolean =>
    candidate !== null && matchesTokens(tokens, toLowerCodePoints(candidate));

  const allMatches = rows.filter((row) => inScope(row) && matches(fieldOf(row))).map((row) => row.id);
  oracleMatchIds = allMatches;
  oracleLowestId = allMatches.length > 0 ? allMatches[0] : null;

  const directValues = getDirectLookupValues(value, tokens);
  const directIds =
    directValues === null
      ? []
      : rows
          .filter((row) => {
            const v = fieldOf(row);
            return inScope(row) && v !== null && directValues.includes(v) && matches(v);
          })
          .map((row) => row.id);
  directMatchIds = directIds;
  hasMixedCaseShadow = directIds.length > 0 && oracleLowestId !== null && oracleLowestId < directIds[0];

  if (directValues !== null) {
    usedFastPath = true;
    dbQueryCount += 1;
    const directCandidates = rows
      .filter((row) => {
        const v = fieldOf(row);
        return inScope(row) && v !== null && directValues.includes(v);
      })
      .slice(0, 1);
    const directMatch = directCandidates.find((candidate) => matches(fieldOf(candidate)));
    if (directMatch) {
      actualResult = directMatch.id;
      return;
    }
  }

  usedFallback = true;
  const prefilter = toSqliteContainsPrefilter(tokens);
  let after: number | undefined;
  while (true) {
    dbQueryCount += 1;
    const batch = rows
      .filter(
        (row) =>
          inScope(row) && (after === undefined || row.id > after) && sqliteContains(fieldOf(row), prefilter)
      )
      .slice(0, BATCH_SIZE);
    const match = batch.find((candidate) => matches(fieldOf(candidate)));
    if (match) {
      actualResult = match.id;
      return;
    }
    if (batch.length < BATCH_SIZE) {
      actualResult = null;
      return;
    }
    after = batch[batch.length - 1].id;
  }
};

export const errorParity = (): boolean =>
  !hasChecked ||
  (actualThrewBadRequest === oracleThrewBadRequest && (!actualThrewBadRequest || dbQueryCount === 0));

export const noFalsePositives = (): boolean =>
  !hasChecked || actualThrewBadRequest || actualResult === null || oracleMatchIds.includes(actualResult);

export const noFalseNegatives = (): boolean =>
  !hasChecked || actualThrewBadRequest || (actualResult === null) === (oracleMatchIds.length === 0);

export const wildcardAndEscapeLowestIdExact = (): boolean =>
  !hasChecked ||
  actualThrewBadRequest ||
  !lastQueryHasMeta ||
  (!usedFastPath && actualResult === oracleLowestId);

export const fastPathSkipsFallbackOnDirectHit = (): boolean =>
  !hasChecked ||
  actualThrewBadRequest ||
  lastQueryHasMeta ||
  directMatchIds.length === 0 ||
  (usedFastPath && !usedFallback && dbQueryCount === 1 && actualResult === directMatchIds[0]);

export const fallbackLowestIdExact = (): boolean =>
  !hasChecked || actualThrewBadRequest || !usedFallback || actualResult === oracleLowestId;

export const exactLowestIdWhenUnshadowed = (): boolean =>
  !hasChecked || actualThrewBadRequest || hasMixedCaseShadow || actualResult === oracleLowestId;
